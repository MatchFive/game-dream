import { AgentSession } from './session.js';
import { LoopGuard, resultFingerprint } from './guard.js';
import { WRITE_TOOLS } from './tool-kinds.js';
import type { AgentPluginTree } from './plugins.js';
import { extractJson } from '../intake/extract-json.js';
import type {
  ChatToolCall,
  ChatToolSchema,
  ChatUsage,
  ModelProvider,
} from '../types.js';

/**
 * 收工提醒的措辞。要点不是"叫我 finish"，而是"验收项都满足才 finish"——
 * 模型很听话，说 finish 就 finish，得让它先回来对一遍验收标准。
 */
/**
 * 单次工具输出进上下文的上限。
 *
 * 一度压到 8k，本意是防上下文爆掉，结果把 537 行的 survivor.gd 切成永远读不完的碎片，
 * 模型只能一页页翻、翻到预算用尽也不动手。现在给 40k：一整份源文件能一次读完，
 * 靠 session.compact 控制总量。
 */
const MAX_TOOL_OUTPUT = 40_000;

/** 只看不改的提醒：换动作比讲道理有用，模型对这个指令反应很直接。 */
const READ_NUDGE =
  'You have spent several steps reading without changing anything. Stop exploring: '
  + 'pick the closest existing file — list_files its directory if you are unsure of the path — '
  + 'change it with edit_file, then verify. Reading more files will not finish the task.';

/**
 * 连续读满这么多步之后，读结果里加一段警告。
 *
 * 这个数**必须明显小于步数预算**，否则保险永远来不及触发：
 * 原来两者都是 24，最后一步正好用完预算，闸门一次都没关上，
 * 于是整个 turn 全是 read_file（现场：24 步、52 次工具调用、0 处修改）。
 *
 * 注意它**只警告、不拦截**。一度是硬拒，结果现场 400 步里有 116 次被拒：
 * 模型要改的文件偏偏还没读过，读不到就只能换着路径继续猜，越猜越读不到。
 * 扣住信息从来不能让它写出正确的代码，只会把步数烧在试探上。
 */
const READ_LIMIT = 10;

/**
 * 连续这么多步**没有拿到任何新信息**，才认定在原地打转。
 *
 * 一开始写成"连续 30 步没有写入"，结果第一轮就误杀了：模型在分页读一个 3482 行的
 * 文件（offset 1→1020→1350→…），30 步全是有信息增量的读取，却被判成空转。
 * 探索不是空转——反复读同一段、或被守卫拦下才是。判据改成"结果指纹是否见过"。
 */
const STALL_LIMIT = 30;

/**
 * 连续这么多步**没有写入**也收工，哪怕每步都在读新内容。
 *
 * 光有"新信息"不够：一个几千行的工程可以一直读下去。读 80 步还不动一行代码，
 * 说明它不是在准备动手，是在漫游。这个上限要明显高于正常探索（实测首改平均 27 步）。
 */
const NO_WRITE_LIMIT = 80;

/**
 * 研究硬闸：连续这么多步没写入后，**读类工具直接拒绝**。
 *
 * 现场：加压提示从第 20 步就发（20/25/30 各一次），模型照读不误，一路读到 36 步，
 * 还在 grep 同一个文件的不同关键字。软提示对这类"研究癖"无效，必须断开信息供给：
 * 拿不到新内容，它才会去写。最多连拒 5 次——拒够就放行，避免真的卡死。
 */
const RESEARCH_BLOCK = 25;
const RESEARCH_BLOCK_GRACE = 5;

/**
 * 写成功一次之后，下一次的阻断阈值要更早到。
 *
 * 现场：第 28 步被拒 4 次后终于在 30 步改了一行，然后阈值清零、又能读 25 步——
 * 于是"改一行 → 读 25 步 → 再被拒 → 再改一行"，43 步只落地一次编辑。
 * 每次写入把阈值收紧 5 步（最低 12），逼它把修改连着做完。
 */


/** 连续这么多步没写入就开始加压：研究不是交付物 */
const RESEARCH_STEPS = 20;

/**
 * 读类结果的头部提示。两条独立压力：
 * - 没有新信息 → 说明在打转；
 * - 迟迟不写   → 说明在无限研究。现场有 80 步全在读、一次 verify 都没跑的一轮，
 *   只靠最后"止损"太晚：到第 20 步就该说"下一笔应该是写"。
 */
const readWarning = (idle: number, noWrite: number): string => {
  const notes: string[] = [];
  if (idle >= READ_LIMIT) notes.push(`${idle} steps without new information.`);
  if (noWrite >= RESEARCH_STEPS) {
    notes.push(`${noWrite} steps without a single edit — research is not the deliverable; write before reading more.`);
  }
  if (notes.length === 0) return '';
  return `[warning] ${notes.join(' ')}`;
};

/** 守卫拦下之后给模型的一句说明（会作为 user 消息追加） */
function describeGuard(event: { kind: string; tool: string; step: number; refStep?: number }): string {
  if (event.kind === 'dup-call') {
    return `第 ${event.step} 步的 ${event.tool} 与第 ${event.refStep} 步参数完全相同，已直接返回上次结果，没有再次执行。`
      + '换参数、换工具，或者基于已有结果往下做。';
  }
  if (event.kind === 'cycle') {
    return `检测到循环：${event.tool} 让动作序列回到了之前的状态。换别的信息源，或直接开始实现。`;
  }
  return `已经拦下第 ${event.step} 步的 ${event.tool}：同样的调用重复太多次，结果不会变。`;
}

/**
 * 硬闸期间"定位"类工具可以再用几次。
 *
 * 定位（grep/glob/outline/list_files）每次几 KB，是"找到地方"的必要动作；
 * 阅读（read_file）每次几十 KB。混在一起计量会让定位先把配额烧光。
 */
const LOCATE_BUDGET = 8;

/** 会往上下文里灌大段原文的工具：只有它们受"新文件"限制 */
const READING_TOOLS = new Set(['read_file']);

/** 会产生"新信息"的工具：读了没见过的内容，就算有进展 */
const INFO_TOOLS = new Set([
  'read_file', 'list_files', 'read_skill', 'search', 'grep', 'glob', 'outline', 'list_art', 'find_art',
  'verify', 'check_script', 'run_game', 'playtest',
]);

/** 哪些工具算"只看不改" */
const READ_ONLY = new Set([
  'read_file', 'list_files', 'read_skill', 'search', 'grep', 'glob', 'outline', 'list_art', 'find_art',
]);

/**
 * 这些工具重复调用是**正常流程**，不该被判成环：
 * 轮询要一直问同一个 job、改完要再跑一次 verify、写文件失败要重写。
 */
const REPEATABLE = new Set([
  'wait', 'poll', 'poll_job', 'job_status', 'verify', 'run', 'compose', 'finish',
  'write_file', 'patch', 'edit_file', 'apply_patch', 'delete_file',
  'todo_write', 'list_tools',
]);

/**
 * 收工提示。
 *
 * 现场：verify 全过、计划也勾完了，模型还在把模块里的文件逐个读完——40 步耗光，
 * 一次 finish 都没调。旧文案是"检查每个验收项，都满足了就 finish"，语气是**建议**，
 * 而且要到预算 40% 才开始说。可 `canFinish()` 为真本身就是"闸门过了 + 改了文件 + 有计划"
 * 的完整证据，这时候继续读文件没有任何收益。
 *
 * 所以：一旦可以收工就立刻说，并明确"不要再读"。
 */
const FINISH_NUDGE =
  'The round is done: verification passed, the plan is complete, files are changed. Call finish now. '
  + 'Do not read more files and do not re-check what the gates already passed — that only burns steps. '
  + 'If an acceptance item truly cannot be met under the stated rules, say so in the finish summary '
  + 'instead of adding new systems or constants to force it.';

/** 已经可以收工、却还在读：每隔几步再说一次（不提频率会退化成每步一顶） */
const FINISH_NUDGE_GAP = 4;

/**
 * 闸门全绿后连续这么多步没改文件，就替模型收工（见 autoFinishReached）。
 *
 * 6 步太紧：实测那一轮在第 45 步刚说出"测量结果是决定性的"、正要下结论时被关掉，
 * 调试用的 TEMP 打印还留在项目里。10 步给"读完 → 下结论 → 收尾"留出余量。
 */
const AUTO_FINISH_STEPS = 10;

export interface HarnessToolResult {
  ok: boolean;
  output: string;
  data?: unknown;
}

export interface HarnessTool<TContext> {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  execute(
    args: Record<string, unknown>,
    context: TContext,
  ): Promise<HarnessToolResult>;
}

export interface HarnessUsage extends ChatUsage {
  calls: number;
  costUsd?: number;
}

export interface TokenCostRates {
  promptPerToken: number;
  completionPerToken: number;
  cachedPerToken?: number;
}

export interface BudgetExceeded {
  kind: 'total-tokens' | 'prompt-tokens' | 'cost';
  limit: number;
  used: number;
}

export interface HarnessLoopOptions<TContext> {
  system: string;
  initialUser: string;
  provider: ModelProvider;
  tools: HarnessTool<TContext>[];
  context: TContext;
  maxSteps: number;
  /** 连续多少步没有新信息就提前结束（默认 30） */
  stallSteps?: number;
  /** 连续多少步没有写入就提前结束（默认 80） */
  noWriteLimit?: number;
  maxTokens?: number;
  maxPromptTokens?: number;
  maxCostUsd?: number;
  costRates?: TokenCostRates;
  compactChars?: number;
  nativeTools?: boolean;
  stream?: boolean;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  session?: AgentSession;
  pluginTree?: AgentPluginTree<TContext>;
  cacheBreakpoints?: boolean;
  canFinish: () => { ok: boolean; reason?: string };
  onSession?: (session: AgentSession) => void;
  onToolResult?: (
    tool: string,
    result: HarnessToolResult,
    session: AgentSession,
  ) => void;
}

export interface HarnessLoopResult {
  session: AgentSession;
  actions: string[];
  steps: number;
  finished: boolean;
  /** 提前结束：连续多步没有任何文件改动（不是步数用尽，也不是验收失败） */
  stalled?: boolean;
  /** finished / stalled / max-steps / budget / stopped */
  stopReason?: string;
  usage: HarnessUsage;
  budgetExceeded?: BudgetExceeded;
}

function parseAction(raw: string): { tool: string; args: Record<string, unknown> } {
  const value = extractJson(raw) as Record<string, unknown>;
  const tool = typeof value.tool === 'string' ? value.tool : '';
  if (!tool) throw new Error('model action has no tool');
  const args =
    typeof value.args === 'object' && value.args !== null
      ? (value.args as Record<string, unknown>)
      : {};
  return { tool, args };
}

/**
 * Small DSH-inspired turn/step driver: model request -> action -> tool ->
 * append-only session -> repeat. Tool execution and finish policy are supplied
 * by the caller so GameDream tools stay outside the generic loop.
 */
export class AgentLoop<TContext> {
  private readonly options: HarnessLoopOptions<TContext>;

  constructor(options: HarnessLoopOptions<TContext>) {
    this.options = options;
  }

  async run(): Promise<HarnessLoopResult> {
    const { options } = this;
    const session =
      options.session ??
      new AgentSession(options.system, options.initialUser);
    const usage: HarnessUsage = {
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
    };
    const actions: string[] = [];
    let finished = false;
    let steps = 0;
    let budgetExceeded: BudgetExceeded | undefined;
    const checkBudget = (): BudgetExceeded | undefined => {
      const total = usage.promptTokens + usage.completionTokens;
      if (options.costRates) {
        const cached = Math.min(usage.cachedTokens, usage.promptTokens);
        const uncached = usage.promptTokens - cached;
        usage.costUsd = uncached * options.costRates.promptPerToken
          + cached * (options.costRates.cachedPerToken ?? options.costRates.promptPerToken)
          + usage.completionTokens * options.costRates.completionPerToken;
      }
      if (
        options.maxTokens !== undefined
        && Number.isFinite(options.maxTokens)
        && options.maxTokens > 0
        && total >= options.maxTokens
      ) {
        return { kind: 'total-tokens', limit: options.maxTokens, used: total };
      }
      if (
        options.maxPromptTokens !== undefined
        && Number.isFinite(options.maxPromptTokens)
        && options.maxPromptTokens > 0
        && usage.promptTokens >= options.maxPromptTokens
      ) {
        return {
          kind: 'prompt-tokens',
          limit: options.maxPromptTokens,
          used: usage.promptTokens,
        };
      }
      if (
        options.maxCostUsd !== undefined
        && Number.isFinite(options.maxCostUsd)
        && options.maxCostUsd > 0
        && (usage.costUsd ?? 0) >= options.maxCostUsd
      ) {
        return { kind: 'cost', limit: options.maxCostUsd, used: usage.costUsd ?? 0 };
      }
      return undefined;
    };
    const tools = options.pluginTree?.resolveTools(options.tools) ?? options.tools;
    const cacheKey = options.cacheBreakpoints ? session.prefixHash() : undefined;
    const pluginContext = (step: number) => ({
      session,
      step,
      context: options.context,
    });
    const toolSchemas: ChatToolSchema[] | undefined = options.nativeTools
      ? tools.map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters:
              tool.inputSchema ?? {
                type: 'object',
                properties: {},
                additionalProperties: true,
              },
          },
        }))
      : undefined;
    const save = () => options.onSession?.(session);

    session.record('turn/start', 0);
    save();

    // 一旦 canFinish() 为真就立刻催收工，之后按间隔重提。
    // 以前要"步数过半"才开始催，而且文案是"检查一下验收项"——现场 verify 全过、
    // 计划也勾完了，模型还在逐个读模块文件，40 步耗光都没调 finish。
    let lastFinishNudgeAt = Number.NEGATIVE_INFINITY;
    /** 上一轮判定是否已经可以收工：用来抓"刚刚变绿"这一刻，立刻说一次 */
    let finishReady = false;
    /** 上一次说"只差一份计划"的步数 */
    let lastBlockerNudgeAt = Number.NEGATIVE_INFINITY;
    /**
     * 连续"只看不改"的步数，到 6 步就明确要求动手。
     * 实测推理模型会一路 read_file / list_files，把 32 步全花在探索上，一步不写。
     *
     * 只由**真的改了文件**清零：一度是"任何非读工具都清零"，于是模型学会了
     * 每读 10 个文件调一次 todo_write，把预算无限刷回来（现场 21 次 todo_write）。
     */
    /** 连续"没有新信息"的步数：写入、或读到没见过的内容，都算进展 */
    let idleSteps = 0;
    /** 连续"没有写入"的步数：读得再多也有上限 */
    let noWriteSteps = 0;
    /** 判定的停滞类型；undefined 表示还没停 */
    let stalled: 'no-progress' | 'no-write' | undefined;
    /** 见过的工具结果指纹：同一段内容再读一遍不算进展 */
    const seenResults = new Set<string>();
    /** 研究硬闸已经拒了几次（写成功即清零） */
    let researchBlocks = 0;
    /** 本轮成功读过哪些文件、各读了几次：硬闸用它区分"读完一个文件"和"到处乱翻" */
    const fileReads = new Map<string, number>();
    /** 硬闸期间还能做几次"定位"（grep/glob/outline/list_files） */
    let locateUsed = 0;
    /** 拒满次数后置位：主循环据此结束本轮 */
    let researchGiveUp = false;
    /** 同一个文件在硬闸期间还能继续读几次（一遍读完 3000 行约 4-5 次） */
    const FILE_READ_PASS = 6;
    const bumpFileRead = (path: unknown): void => {
      if (typeof path !== 'string' || path.length === 0) return;
      fileReads.set(path, (fileReads.get(path) ?? 0) + 1);
    };
    /** 这一轮写成功过几次：用来收紧下一次的阻断阈值 */
    let writesThisTurn = 0;
    /** 这一轮为什么结束；在 finally 里定稿，随结果带出去 */
    let reason = 'stopped';
    // 不夹到 maxSteps：设成很大的值就是"不启用这条闸"，夹完反而变成"到预算必停"
    const stallSteps = options.stallSteps && options.stallSteps > 0 ? options.stallSteps : STALL_LIMIT;
    const noWriteLimit = options.noWriteLimit && options.noWriteLimit > 0
      ? options.noWriteLimit
      : NO_WRITE_LIMIT;
    let lastNudgedAt = -1;
    // 提醒要能重复：只提醒一次的话，模型那一步没听就再没机会了
  const maybeNudgeReading = (): boolean => {
      if (idleSteps < 6) return false;
      // 每 5 步提醒一次就够：每步都插一条 user 消息，30 步能塞进 30 条噪声
      if (idleSteps - lastNudgedAt < 5) return false;
      lastNudgedAt = idleSteps;
      return true;
    };
    /**
     * 读类工具要不要直接拒绝。
     *
     * 只在"很久没写 + 还没拒够"时拒；拒够次数就放行，宁可让它继续读也不要死锁。
     */
    const researchBlocked = (
      tool: string,
      args: Record<string, unknown>,
    ): HarnessToolResult | undefined => {
      if (!READ_ONLY.has(tool)) return undefined;
      const blockAt = Math.max(12, RESEARCH_BLOCK - writesThisTurn * 5);
      if (noWriteSteps < blockAt) return undefined;

      // 拒满次数还不停手，说明提示对它没用——结束这一轮，而不是放行。
      //
      // 上一版是"拒够 5 次就放行"，实测代价很大：第 26-27 步的 grep 吃掉了配额，
      // 之后 read_file 全被放行，39 步零写入磨到手动喊停。既然它是"不听"，就别再喂。
      if (researchBlocks >= RESEARCH_BLOCK_GRACE) {
        researchGiveUp = true;
        return {
          ok: false,
          output: '[blocked] reading is closed for this turn: too many steps without an edit. '
            + 'Ending the turn so the next attempt starts from a written change instead of more reading.',
        };
      }

      // 两类读取分开计量，因为代价差一个数量级：
      //
      // 1) 定位（grep / glob / outline / list_files）：几 KB，用来"找到地方"，给固定额度；
      // 2) 阅读（read_file）：几十 KB 原文，只放行"已经把开头读过的那个文件"。
      //
      // 上一版把两者混在一起，且只豁免 read_file 的 path。grep 的 path 是**目录**，
      // 永远命中不了豁免表，于是它先把配额烧光，反过来把 read_file 也解封了。
      if (!READING_TOOLS.has(tool)) {
        if (locateUsed < LOCATE_BUDGET) {
          locateUsed += 1;
          return undefined;
        }
      } else {
        // 豁免：把**已经开始读的那个文件**读完。
        //
        // 硬闸要拦的是"到处开新战场"，不是"把要搬的代码读全"。现场一次重构里，
        // 它刚 outline 出结构、正要分页读 _build_hud 全文就被拦，只好凭记忆编——
        // 结果 5 个 HUD 常量里 4 个是编的（HUD_TOP_BAR_HEIGHT 112 写成 40，
        // HUD_BOTTOM_BAR_RECT 换成了另一套 1280x720 坐标）。搬运类任务里，
        // 编造的值会静默改变行为，比不写更糟。
        //
        // 限额是为了不退化成"无限翻同一个文件"：一遍读完 3000 行约 4-5 次。
        const path = typeof args.path === 'string' ? args.path : '';
        const opened = path ? fileReads.get(path) : undefined;
        if (opened !== undefined && opened < FILE_READ_PASS) return undefined;
      }

      researchBlocks += 1;
      return {
        ok: false,
        output: `[blocked] ${noWriteSteps} steps without a single edit: reading is paused so you actually change the project.\n`
          + 'Do this next: pick the file you have been reading most and make the smallest edit that moves the request forward '
          + '(edit_file), then run verify. You already have enough context — more reading will not help.\n'
          + 'If the task is to move/refactor existing code, read the whole block you are moving first: '
          + 'paged reads of a file you already opened are never blocked.',
      };
    };

    /** 读类结果的提示：压力要持续，但不要每步都顶一行同样的字 */
    const readNote = (): string => {
      if (idleSteps < READ_LIMIT && noWriteSteps < RESEARCH_STEPS) return '';
      if (idleSteps >= READ_LIMIT) return readWarning(idleSteps, noWriteSteps);
      return noWriteSteps % 5 === 0 ? readWarning(idleSteps, noWriteSteps) : '';
    };
    /**
     * 该不该插一句"现在就 finish"。
     *
     * 返回 true 的两种情形：刚变成可以收工（立刻说），或距上次提醒已过 `FINISH_NUDGE_GAP` 步。
     * 不能回到"每步都说"——那会让模型跳过收尾直接 finish（曾经第 3 步就收工）。
     */
    const shouldNudgeFinish = (ready: boolean): boolean => {
      if (!ready) {
        finishReady = false;
        return false;
      }
      if (!finishReady) {
        finishReady = true;
        lastFinishNudgeAt = steps;
        return true;
      }
      if (steps - lastFinishNudgeAt >= FINISH_NUDGE_GAP) {
        lastFinishNudgeAt = steps;
        return true;
      }
      return false;
    };

    /**
     * 只差一份计划时也要说话。
     *
     * 现场的另一半问题：verify 已经过了、文件也改了，只因为没调用 todo_write，
     * `canFinish()` 永远是 false，于是"立刻收工"这句提示一次都不会出现，
     * 模型继续把模块里每个文件读一遍，直到步数耗尽。
     * 这里把 canFinish() 给出的**拒绝原因**直接转述给它，并且只在"缺计划"时开口——
     * 缺验收/缺写入的原因会随着干活自然消失，没必要催。
     */
    const finishBlockerNote = (decision: { ok: boolean; reason?: string }): string => {
      if (decision.ok || !decision.reason) return '';
      if (!/todo_write/.test(decision.reason)) return '';
      if (steps - lastBlockerNudgeAt < FINISH_NUDGE_GAP * 2) return '';
      lastBlockerNudgeAt = steps;
      return `You cannot finish yet: ${decision.reason}\n`
        + 'Do that one thing (3-8 items is enough), then call finish — do not keep reading files first.';
    };

    /**
     * 闸门全绿之后还在"最后再确认一遍"：连续这么多步没改文件，就替它收工。
     *
     * 提醒是建议，实测不够：现场一轮 G1–G3 全过、12 个标记全在、diff 也复核过了，
     * 它还在做"final confirming run"和"confirm the final file states"，80 步用完一次
     * finish 都没调。已经绿了还不收工，对用户来说就是"没做完"。
     * 只在**一步都没写**的情况下计数：清理调试代码、补 api.md 这些真实写入会把计数清零，
     * 所以正常的收尾工作不会被这个闸打断。
     */
    let readyIdleSteps = 0;
    /** 这一轮是被"自动收工"结束的（不是模型自己调的 finish） */
    let autoFinished = false;
    const autoFinishReached = (ready: boolean, wrote: boolean): boolean => {
      readyIdleSteps = ready && !wrote ? readyIdleSteps + 1 : 0;
      return readyIdleSteps >= AUTO_FINISH_STEPS;
    };

    // 判环守卫：不设业务轮数上限，靠"重复/循环/无进展"三种判定兜底
    const guard = new LoopGuard({
      isRepeatable: (tool) => REPEATABLE.has(tool),
    });

    try {
      while (steps < options.maxSteps) {
        budgetExceeded = checkBudget();
        if (budgetExceeded) break;
        steps += 1;
        session.record('step/start', steps);
        await options.pluginTree?.onStepStart(pluginContext(steps));
        usage.calls += 1;
        /** 这一步有没有真的改到文件 */
        let wroteThisStep = false;
        /** 这一步有没有拿到之前没见过的内容（读新文件/新段落都算） */
        let freshThisStep = false;
        /** 结果计入"是否新信息"：warning 前缀带步数，必须先剥掉再算指纹 */
        const noteResult = (tool: string, value: HarnessToolResult): void => {
          if (!value.ok) return;
          // 只有"观察"才产生信息。todo_write 的清单回显、写入成功的确认都是新文本，
          // 但它们没有带来任何工程事实——把它们算成进展，等于永远不判空转。
          if (!INFO_TOOLS.has(tool)) return;
          const body = value.output.replace(/^\[warning\][^\n]*\n+/, '');
          const fingerprint = resultFingerprint(body);
          if (seenResults.has(fingerprint)) return;
          seenResults.add(fingerprint);
          freshThisStep = true;
        };
        let raw: string;
        let nativeCalls: ChatToolCall[] = [];
        if (options.stream && options.provider.completeChatStream) {
          const response = await options.provider.completeChatStream(
            {
              messages: session.requestMessages(),
              temperature: 0.1,
              tools: toolSchemas,
              signal: options.signal,
              cacheKey,
            },
            options.onChunk,
          );
          raw = response.content;
          nativeCalls = response.toolCalls ?? [];
          usage.promptTokens += response.usage?.promptTokens ?? 0;
          usage.completionTokens += response.usage?.completionTokens ?? 0;
          usage.cachedTokens += response.usage?.cachedTokens ?? 0;
        } else if (options.provider.completeChatWithUsage) {
          const response = await options.provider.completeChatWithUsage({
            messages: session.requestMessages(),
            temperature: 0.1,
            tools: toolSchemas,
            signal: options.signal,
            cacheKey,
          });
          raw = response.content;
          nativeCalls = response.toolCalls ?? [];
          usage.promptTokens += response.usage?.promptTokens ?? 0;
          usage.completionTokens += response.usage?.completionTokens ?? 0;
          usage.cachedTokens += response.usage?.cachedTokens ?? 0;
        } else if (options.provider.completeChat) {
          raw = await options.provider.completeChat({
            messages: session.requestMessages(),
            temperature: 0.1,
            cacheKey,
          });
        } else {
          raw = await options.provider.complete({
            system: session.system,
            user: session.transcript(),
            temperature: 0.1,
          });
        }

        budgetExceeded = checkBudget();
        if (budgetExceeded) break;

        if (nativeCalls.length > 0) {
          session.appendAssistantToolCalls(raw, nativeCalls);
          let finishRequested = false;
          for (const call of nativeCalls) {
            actions.push(call.name);
            const tool = tools.find((entry) => entry.name === call.name);
            // 这三个要在 if (!tool) 外面声明：结果处理和守卫都在下面的公共段里用
            let result: HarnessToolResult;
            let guardNote: string | undefined;
            let parseError: string | undefined;
            let args: Record<string, unknown> = {};
            if (!tool) {
              result = { ok: false, output: `Unknown tool ${call.name}` };
            } else {
              try {
                const parsed = JSON.parse(call.arguments || '{}') as unknown;
                if (typeof parsed === 'object' && parsed !== null) {
                  args = parsed as Record<string, unknown>;
                }
              } catch (error) {
                parseError = `Invalid arguments for ${call.name}: ${(error as Error).message}`;
              }
              if (parseError) {
                result = { ok: false, output: parseError };
              } else {
                const verdict = guard.before(steps, call.name, args);
                if (verdict.action !== 'allow') {
                  // 重复/循环：不执行工具，把判定结果当成工具结果回给模型
                  result = { ok: verdict.action === 'replay' ? verdict.ok : false, output: verdict.output };
                  guardNote = describeGuard(verdict.event);
                  session.recordGuard(verdict.event.kind, steps, {
                    tool: verdict.event.tool,
                    ...(verdict.event.refStep ? { refStep: verdict.event.refStep } : {}),
                  });
                } else if (READ_ONLY.has(call.name)) {
                  // 平时只警告不拦；但"读了几十步还不写"时断开供给
                  const blocked = researchBlocked(call.name, args);
                  if (blocked) {
                    result = blocked;
                  } else {
                    result = await tool.execute(args, options.context);
                    if (result.ok) bumpFileRead(args.path);
                    const note = readNote();
                    if (note) result = { ...result, output: `${note}\n\n${result.output}` };
                  }
                } else {
                  result = await tool.execute(args, options.context);
                }
              }
            }
            session.appendTool(result.output.slice(0, MAX_TOOL_OUTPUT), call.name, result.ok, call.id);
            // 守卫拦下的结果不算新信息：拒绝文案每次措辞都不同，但它没带来任何工程事实
            if (!guardNote) noteResult(call.name, result);
            if (guardNote) session.appendNudge(guardNote, 'guard');
            if (tool && !parseError && !guardNote) {
              // 结果重复太多次（换着花样做无用功）也要说一句
              const injected = guard.after(steps, call.name, args, result);
              if (injected) {
                session.appendNudge(injected, 'no-progress');
                session.recordGuard('no-progress', steps, { tool: call.name });
              }
            }
            options.onToolResult?.(call.name, result, session);
            await options.pluginTree?.onToolResult({
              ...pluginContext(steps),
              tool: call.name,
              result,
            });
            // 只有"执行成功"的 finish 才算收工：参数被截断、验收证据不足、计划没勾完，
            // 这些都会让 finish 返回 ok:false，不能因为"名字叫 finish"就判定完成。
            if (call.name === 'finish' && result.ok) finishRequested = true;
            if (WRITE_TOOLS.has(call.name) && result.ok) {
              wroteThisStep = true;
              researchBlocks = 0;
              writesThisTurn += 1;
              locateUsed = 0;
            }
          }
          session.record('step/end', steps);
          idleSteps = wroteThisStep || freshThisStep ? 0 : idleSteps + 1;
          noWriteSteps = wroteThisStep ? 0 : noWriteSteps + 1;
          const decision = options.canFinish();
          if (maybeNudgeReading()) session.appendNudge(READ_NUDGE, 'reading');
          if (!finishRequested && shouldNudgeFinish(decision.ok)) {
            session.appendNudge(FINISH_NUDGE, 'finish');
          }
          if (!finishRequested) {
            const blocker = finishBlockerNote(decision);
            if (blocker) session.appendNudge(blocker, 'finish-blocked');
          }
          if (!finishRequested && autoFinishReached(decision.ok, wroteThisStep)) {
            autoFinished = true;
          }
          session.compact(options.compactChars);
          session.checkpoint(`step ${steps}`);
          save();
          if (finishRequested) {
            if (!decision.ok) {
              session.appendNudge(
                `Cannot finish: ${decision.reason ?? 'verification has not passed'}. Fix the project and call verify again.`,
                'finish-rejected',
              );
              save();
              continue;
            }
            finished = true;
            break;
          }
          if (autoFinished) {
            finished = true;
            session.appendNudge(
              `Round closed automatically: verification passed and the last ${readyIdleSteps} steps changed nothing, `
              + 'but the model never called finish. The work is recorded; a human should confirm the acceptance items.',
              'auto-finish',
            );
            save();
            break;
          }
          if (idleSteps >= stallSteps) {
            stalled = 'no-progress';
            break;
          }
          if (noWriteSteps >= noWriteLimit) {
            stalled = 'no-write';
            break;
          }
          // 拒满次数还在读：结束本轮，不要放行让它磨到步数上限
          if (researchGiveUp) {
            stalled = 'no-write';
            break;
          }
          continue;
        }

        let action: { tool: string; args: Record<string, unknown> };
        try {
          action = parseAction(raw);
        } catch (error) {
          session.appendNudge(
            `Previous response was invalid: ${(error as Error).message}. Return one JSON action.`,
            'invalid-action',
          );
          save();
          continue;
        }

        actions.push(action.tool);
        const tool = tools.find((entry) => entry.name === action.tool);
        if (!tool) {
          session.appendNudge(
            `Unknown tool ${action.tool}. Available: ${tools.map((entry) => entry.name).join(', ')}.`,
            'unknown-tool',
          );
          save();
          continue;
        }

        const verdict = guard.before(steps, action.tool, action.args);
        let guardNote: string | undefined;
        let result: HarnessToolResult;
        if (verdict.action !== 'allow') {
          result = { ok: verdict.action === 'replay' ? verdict.ok : false, output: verdict.output };
          guardNote = describeGuard(verdict.event);
          session.recordGuard(verdict.event.kind, steps, {
            tool: verdict.event.tool,
            ...(verdict.event.refStep ? { refStep: verdict.event.refStep } : {}),
          });
        } else {
          const blocked = researchBlocked(action.tool, action.args);
          if (blocked) {
            result = blocked;
          } else {
            result = await tool.execute(action.args, options.context);
            if (result.ok) bumpFileRead(action.args.path);
            const note = readNote();
            if (note) result = { ...result, output: `${note}\n\n${result.output}` };
          }
        }
        session.appendAssistant(raw);
        session.appendTool(result.output.slice(0, MAX_TOOL_OUTPUT), action.tool, result.ok);
        if (!guardNote) noteResult(action.tool, result);
        if (guardNote) session.appendNudge(guardNote, 'guard');
        if (!guardNote) {
          const injected = guard.after(steps, action.tool, action.args, result);
          if (injected) {
            session.appendNudge(injected, 'no-progress');
            session.recordGuard('no-progress', steps, { tool: action.tool });
          }
        }
        options.onToolResult?.(action.tool, result, session);
        await options.pluginTree?.onToolResult({
          ...pluginContext(steps),
          tool: action.tool,
          result,
        });
        session.record('step/end', steps);

        if (WRITE_TOOLS.has(action.tool) && result.ok) {
          wroteThisStep = true;
          researchBlocks = 0;
          writesThisTurn += 1;
          locateUsed = 0;
        }
        idleSteps = wroteThisStep || freshThisStep ? 0 : idleSteps + 1;
        noWriteSteps = wroteThisStep ? 0 : noWriteSteps + 1;
        const decision = options.canFinish();
        if (maybeNudgeReading()) session.appendNudge(READ_NUDGE, 'reading');
        if (action.tool !== 'finish' && shouldNudgeFinish(decision.ok)) {
          session.appendNudge(FINISH_NUDGE, 'finish');
        }
        if (action.tool !== 'finish') {
          const blocker = finishBlockerNote(decision);
          if (blocker) session.appendNudge(blocker, 'finish-blocked');
          if (autoFinishReached(decision.ok, wroteThisStep)) autoFinished = true;
        }
        if (steps === options.maxSteps - 2) {
          session.appendNudge(
            'Step budget is almost exhausted. If the requested demo is complete, run verify and call finish now; do not keep reading files.',
            'budget',
          );
        }
        session.compact(options.compactChars);
        session.checkpoint(`step ${steps}`);
        save();

        if (action.tool === 'finish') {
          if (!result.ok) {
            // finish 本身被拒（参数/验收/复核），继续干，不要标记完成
            save();
            continue;
          }
          if (!decision.ok) {
            session.appendNudge(
              `Cannot finish: ${decision.reason ?? 'verification has not passed'}. Fix the project and call verify again.`,
              'finish-rejected',
            );
            save();
            continue;
          }
          finished = true;
          break;
        }
        if (autoFinished) {
          finished = true;
          session.appendNudge(
            `Round closed automatically: verification passed and the last ${readyIdleSteps} steps changed nothing, `
            + 'but the model never called finish. The work is recorded; a human should confirm the acceptance items.',
            'auto-finish',
          );
          save();
          break;
        }
        if (idleSteps >= stallSteps) {
          stalled = 'no-progress';
          break;
        }
        if (noWriteSteps >= noWriteLimit) {
          stalled = 'no-write';
          break;
        }
        if (researchGiveUp) {
          stalled = 'no-write';
          break;
        }
      }
    } finally {
      if (stalled) {
        // 说清事实，别让人去猜"是卡住了还是还在跑"；两种停滞的病因不同，文案不能共用
        session.appendNudge(
          stalled === 'no-write'
            ? `Stopped after ${noWriteSteps} steps of reading without a single edit. `
              + 'Exploration is not the deliverable: pick one file and change it (edit_file), then verify.'
            : `Stopped after ${idleSteps} steps with no new information: the same results keep coming back. `
              + 'Change one concrete file first (edit_file on an existing loader/runtime), then verify.',
          stalled === 'no-write' ? 'no-write' : 'stalled',
        );
      }
      reason = finished
        ? autoFinished
          ? 'auto-finished'
          : 'finished'
        : budgetExceeded
          ? 'budget'
          : stalled === 'no-write'
            ? 'no-write'
            : stalled
              ? 'stalled'
              : steps >= options.maxSteps
                ? 'max-steps'
                : 'stopped';
      session.recordTurnEnd(finished, steps, reason);
      save();
    }

    const result: HarnessLoopResult = {
      session,
      actions,
      steps,
      finished,
      usage,
      budgetExceeded,
      stopReason: reason,
      ...(stalled ? { stalled: true } : {}),
    };
    await options.pluginTree?.onFinish(pluginContext(steps), result);
    return result;
  }
}
