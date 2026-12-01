import { AgentSession } from './session.js';
import { LoopGuard } from './guard.js';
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
  + 'edit the files named in the request with write_file or patch now, then verify.';

/**
 * 连续读满这么多步之后，读工具直接拒绝——只能写。
 *
 * 这个数**必须明显小于步数预算**，否则保险永远来不及触发：
 * 原来两者都是 24，最后一步正好用完预算，闸门一次都没关上，
 * 于是整个 turn 全是 read_file（现场：24 步、52 次工具调用、0 处修改）。
 */
const READ_LIMIT = 10;

const READ_LIMIT_MESSAGE =
  `Read budget exhausted for this turn: ${READ_LIMIT}+ steps of reading without a single edit. `
  + 'Do not read more. Use write_file or patch on the file named in the request, then verify.';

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

/** 哪些工具算"只看不改" */
const READ_ONLY = new Set(['read_file', 'list_files', 'read_skill', 'search', 'grep', 'list_art', 'find_art']);

/**
 * 这些工具重复调用是**正常流程**，不该被判成环：
 * 轮询要一直问同一个 job、改完要再跑一次 verify、写文件失败要重写。
 */
const REPEATABLE = new Set([
  'wait', 'poll', 'poll_job', 'job_status', 'verify', 'run', 'compose', 'finish',
  'write_file', 'patch', 'edit_file', 'apply_patch', 'delete_file',
  'todo_write', 'list_tools',
]);

const FINISH_NUDGE =
  'Verification is clean. Check every acceptance item in the request: if they are all met, call finish; '
  + 'otherwise keep implementing the missing parts (do not finish early).';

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

    // 只在"步数过半 + verify 通过"时提醒一次收工。
    // 以前是只要 verify 通过就每步都催，模型第 3 步就 finish，需求里的功能一个没做。
    let finishNudged = false;
    /**
     * 连续"只看不改"的步数，到 6 步就明确要求动手。
     * 实测推理模型会一路 read_file / list_files，把 32 步全花在探索上，一步不写。
     */
    let idleReads = 0;
    let lastNudgedAt = -1;
    // 提醒要能重复：只提醒一次的话，模型那一步没听就再没机会了
  const maybeNudgeReading = (): boolean => {
      if (idleReads < 6) return false;
      if (idleReads === lastNudgedAt) return false;
      lastNudgedAt = idleReads;
      return true;
    };
    const canNudgeFinish = (): boolean =>
      !finishNudged
      && options.canFinish().ok
      && steps >= Math.max(3, Math.ceil(options.maxSteps * 0.4));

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
                } else if (READ_ONLY.has(call.name) && idleReads >= READ_LIMIT) {
                  result = { ok: false, output: READ_LIMIT_MESSAGE };
                } else {
                  result = await tool.execute(args, options.context);
                }
              }
            }
            session.appendTool(result.output.slice(0, MAX_TOOL_OUTPUT), call.name, result.ok, call.id);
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
            idleReads = READ_ONLY.has(call.name) ? idleReads + 1 : 0;
          }
          session.record('step/end', steps);
          const decision = options.canFinish();
          if (maybeNudgeReading()) session.appendNudge(READ_NUDGE, 'reading');
          if (canNudgeFinish()) {
            finishNudged = true;
            session.appendNudge(FINISH_NUDGE, 'finish');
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
          result = READ_ONLY.has(action.tool) && idleReads >= READ_LIMIT
            ? { ok: false, output: READ_LIMIT_MESSAGE }
            : await tool.execute(action.args, options.context);
        }
        session.appendAssistant(raw);
        session.appendTool(result.output.slice(0, MAX_TOOL_OUTPUT), action.tool, result.ok);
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

        idleReads = READ_ONLY.has(action.tool) ? idleReads + 1 : 0;
        const decision = options.canFinish();
        if (maybeNudgeReading()) session.appendNudge(READ_NUDGE, 'reading');
        if (canNudgeFinish()) {
          finishNudged = true;
          session.appendNudge(FINISH_NUDGE, 'finish');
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
      }
    } finally {
      const reason = finished
        ? 'finished'
        : budgetExceeded
          ? 'budget'
          : steps >= options.maxSteps
            ? 'max-steps'
            : 'stopped';
      session.recordTurnEnd(finished, steps, reason);
      save();
    }

    const result: HarnessLoopResult = { session, actions, steps, finished, usage, budgetExceeded };
    await options.pluginTree?.onFinish(pluginContext(steps), result);
    return result;
  }
}
