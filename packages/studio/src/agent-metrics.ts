import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Agent 执行分析：把"跑完了没有"升级成"跑得好不好"。
 *
 * 起因是一轮 400 步、669 次工具调用的真实运行：结论只有一句"步数熔断"，
 * 而实际发生的事是 41% 的调用在空转（读被拒、同参重复、路径不存在），
 * 15 次成功写入里 8 次写进了不生效的镜像目录。这些没有一个能从"失败"两个字里看出来。
 *
 * 这个模块只做三件事，都不产生副作用：
 * 1. **采集**：从 `.gamedream/studio` 里把每一轮的事实读出来（不改任何东西）；
 * 2. **汇总**：按工具、按需求、按结局给出成功率与空转构成；
 * 3. **诊断**：把数字翻成"下一版该改哪里"，按严重度排序。
 *
 * 它刻意不猜：所有指标都能指回某一轮的某一条事件，否则就是编的。
 */

/** 一次调用为什么白费。分类是为了能"按病因开药"，不是为了好看。 */
export type WasteKind =
  | 'readBudget'   // 被读预算拒绝（旧行为，已改为只警告）
  | 'dupCall'      // 同参数重复，直接回放/拒绝
  | 'missingPath'  // not a file：路径猜错
  | 'missingFile'  // ENOENT / 模板/依赖缺失
  | 'denied'       // 权限拒绝
  | 'scriptError'  // GDScript 检查或运行时报错
  | 'editMismatch' // old_string 不匹配
  | 'escape'       // 路径越界
  | 'other';

const WASTE_LABEL: Record<WasteKind, string> = {
  readBudget: '读预算拒绝',
  dupCall: '同参重复',
  missingPath: '路径不存在',
  missingFile: '文件/模板缺失',
  denied: '权限拒绝',
  scriptError: '脚本报错',
  editMismatch: '编辑锚点不匹配',
  escape: '路径越界',
  other: '其它失败',
};

const WASTE_KINDS = Object.keys(WASTE_LABEL) as WasteKind[];

/** 只有这些工具算"改了东西"（和 loop.ts 的口径保持一致） */
const WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'patch', 'apply_patch', 'delete_file',
  'scaffold', 'compose', 'import_art', 'generate_art',
]);

/** 镜像目录：写进去不生效（compose 会覆盖，游戏也不读） */
const MIRROR_PREFIX = '.gamedream/';

function classifyFailure(tool: string, text: string): WasteKind {
  if (/Read budget exhausted|consecutive steps without a single file change/.test(text)) return 'readBudget';
  if (/已经试过|参数完全相同|same arguments/.test(text)) return 'dupCall';
  if (/^not a file|No similar path exists/.test(text)) return 'missingPath';
  if (/ENOENT|no such file or directory|not found: |skill kit not found|template\.yaml/.test(text)) return 'missingFile';
  if (/Permission denied|denied by policy|approval/i.test(text)) return 'denied';
  if (/check failed|Parse Error|SCRIPT ERROR|Failed to load script/.test(text)) return 'scriptError';
  if (/old_string not found|old_string appears/.test(text)) return 'editMismatch';
  if (/path escapes project/.test(text)) return 'escape';
  return 'other';
}

/** 写操作的真实目标路径：工具结果里带 "to <path>" / "edited <path>" */
function writtenPath(tool: string, text: string): string | undefined {
  if (!WRITE_TOOLS.has(tool)) return undefined;
  if (tool === 'scaffold' || tool === 'compose') return undefined;
  const match = /^(?:Wrote \d+ bytes to|edited|Patched)\s+([^\s(]+)/.exec(text.trim());
  return match?.[1]?.replaceAll('\\', '/');
}

interface RoundEvent {
  type?: string;
  step?: number;
  tool?: string;
  ok?: boolean;
  content?: string;
  kind?: string;
  finished?: boolean;
  reason?: string;
}

export interface ToolStat {
  tool: string;
  calls: number;
  ok: number;
  failed: number;
  /** 0..1；没有调用时为 0 */
  okRate: number;
  waste: Partial<Record<WasteKind, number>>;
}

export interface RoundMetrics {
  /** 批次 id（也是轮次 id 的前缀） */
  id: string;
  roundId: string;
  requestId?: string;
  prompt: string;
  provider?: string;
  skill?: string;
  startedAt?: string;
  /** 跑完这一轮花了多少毫秒（来自批次记录的 startedAt/finishedAt） */
  durationMs?: number;
  steps: number;
  calls: number;
  ok: number;
  failed: number;
  okRate: number;
  finished: boolean;
  reason?: string;
  /** 第几步第一次真正改到文件；没改过就是 null */
  firstChangeStep: number | null;
  /** 每改一次文件平均花多少步 */
  stepsPerChange: number | null;
  writes: number;
  /** 写进真实源码目录的次数 */
  effectiveWrites: number;
  /** 写进 .gamedream 镜像的次数（不生效） */
  mirrorWrites: number;
  files: Array<{ path: string; added: number; removed: number }>;
  added: number;
  removed: number;
  compacts: number;
  nudges: number;
  guards: Partial<Record<string, number>>;
  waste: Partial<Record<WasteKind, number>>;
  usage?: { promptTokens?: number; completionTokens?: number; costUsd?: number };
  gates?: Record<string, string>;
  missingMarkers?: number;
}

export interface AgentMetrics {
  root: string;
  rounds: RoundMetrics[];
  totals: {
    rounds: number;
    steps: number;
    calls: number;
    ok: number;
    failed: number;
    okRate: number;
    finished: number;
    /** 验收闸门（G1-G3）全过的轮数 */
    gatesPassed: number;
    /** 所有轮次加起来缺多少个必须打印的标记 */
    missingMarkers: number;
    effectiveWrites: number;
    mirrorWrites: number;
    files: number;
    added: number;
    removed: number;
  };
  outcomes: Record<string, number>;
  byTool: ToolStat[];
  waste: Record<WasteKind, number>;
  /** 按需求聚合：同一条需求重跑了几轮、总共烧了多少步 */
  byRequest: Array<{
    requestId: string;
    title: string;
    rounds: number;
    steps: number;
    finished: number;
    outcomes: string[];
  }>;
}

export interface AgentMetricsOptions {
  requestId?: string;
  /** 只看最近 N 轮（默认全部） */
  limit?: number;
}

interface BatchFile {
  id?: string;
  prompt?: string;
  requestId?: string;
  provider?: string;
  skill?: string;
  status?: string;
  maxSteps?: number;
  createdAt?: string;
  retryOf?: string;
  candidates?: Array<{
    id?: string;
    status?: string;
    startedAt?: string;
    finishedAt?: string;
    report?: {
      steps?: number;
      finished?: boolean;
      reason?: string;
      actions?: string[];
      missingMarkers?: string[];
      usage?: { promptTokens?: number; completionTokens?: number; costUsd?: number };
      verify?: { gates?: Record<string, { status?: string }> };
    };
  }>;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function readEvents(file: string): RoundEvent[] {
  if (!existsSync(file)) return [];
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events: RoundEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as RoundEvent);
    } catch {
      // 写到一半的行跳过
    }
  }
  return events;
}

const bump = <K extends string>(bag: Partial<Record<K, number>>, key: K): void => {
  bag[key] = (bag[key] ?? 0) + 1;
};

/**
 * 一条会话的逐调用事实。
 *
 * 用 `step/start` 计数而不是拿数组下标当步数：一轮里一步可以并发多个工具调用，
 * 用下标会把"第 29 步，4 个调用"算成"第 29、30、31、32 步"。
 */
function summarizeEvents(events: RoundEvent[]): {
  steps: number;
  calls: number;
  ok: number;
  failed: number;
  firstChangeStep: number | null;
  writes: number;
  effectiveWrites: number;
  mirrorWrites: number;
  files: Map<string, { added: number; removed: number }>;
  compacts: number;
  nudges: number;
  guards: Partial<Record<string, number>>;
  waste: Partial<Record<WasteKind, number>>;
  turns: RoundEvent[];
} {
  let step = 0;
  let calls = 0;
  let ok = 0;
  let failed = 0;
  let firstChangeStep: number | null = null;
  let writes = 0;
  let effectiveWrites = 0;
  let mirrorWrites = 0;
  const files = new Map<string, { added: number; removed: number }>();
  const guards: Partial<Record<string, number>> = {};
  const waste: Partial<Record<WasteKind, number>> = {};
  let compacts = 0;
  let nudges = 0;
  const turns: RoundEvent[] = [];

  for (const event of events) {
    if (event.type === 'step/start') {
      step = event.step ?? step + 1;
      continue;
    }
    if (event.type === 'turn/end') turns.push(event);
    if (event.type === 'session/compact') compacts += 1;
    if (event.type === 'system/nudge') nudges += 1;
    if (event.type === 'guard/fire') bump(guards, String(event.kind ?? 'guard'));
    if (event.type !== 'tool/result') continue;

    const tool = String(event.tool ?? 'tool');
    const text = String(event.content ?? '');
    calls += 1;
    if (event.ok === false) {
      failed += 1;
      bump(waste, classifyFailure(tool, text));
      continue;
    }
    ok += 1;
    const path = writtenPath(tool, text);
    if (!path) continue;

    writes += 1;
    if (path.startsWith(MIRROR_PREFIX)) mirrorWrites += 1;
    else effectiveWrites += 1;
    if (firstChangeStep === null) firstChangeStep = step;
    const stats = /\+(\d+)\s+[−-](\d+)/.exec(text);
    const current = files.get(path) ?? { added: 0, removed: 0 };
    current.added += Number(stats?.[1] ?? 0);
    current.removed += Number(stats?.[2] ?? 0);
    files.set(path, current);
  }

  return {
    steps: step,
    calls,
    ok,
    failed,
    firstChangeStep,
    writes,
    effectiveWrites,
    mirrorWrites,
    files,
    compacts,
    nudges,
    guards,
    waste,
    turns,
  };
}

/** 从批次记录里拿"这一轮为什么跑"以及模型自己报的 usage/验收 */
function batchRoots(root: string): string[] {
  const dir = join(root, '.gamedream', 'studio', 'agent');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name))
    .filter((path) => existsSync(join(path, 'batch.json')));
}

export function collectAgentMetrics(
  root: string,
  options: AgentMetricsOptions = {},
): AgentMetrics {
  const rounds: RoundMetrics[] = [];
  const roundEvents = new Map<string, RoundEvent[]>();
  const batches: Array<{ batch: BatchFile; dir: string }> = [];
  for (const dir of batchRoots(root)) {
    const batch = readJson<BatchFile>(join(dir, 'batch.json'));
    if (!batch?.id) continue;
    if (options.requestId && batch.requestId !== options.requestId) continue;
    // 取成局部常量：TS 的属性收窄会被后面的函数调用打断
    batches.push({ batch, dir });
  }
  batches.sort((left, right) => (left.batch.createdAt ?? '').localeCompare(right.batch.createdAt ?? ''));
  const selected = options.limit && options.limit > 0 ? batches.slice(-options.limit) : batches;

  for (const { batch } of selected) {
    const batchId = String(batch.id);
    for (const [index, candidate] of (batch.candidates ?? []).entries()) {
      const roundId = candidate.id ?? `${batchId}-${index + 1}`;
      const events = readEvents(join(root, '.gamedream', 'studio', 'sessions', `${roundId}.jsonl`));
      roundEvents.set(roundId, events);
      const summary = summarizeEvents(events);
      const report = candidate.report;
      const finished = report?.finished ?? summary.turns.at(-1)?.finished === true;
      const reason = report?.reason ?? summary.turns.at(-1)?.reason;
      const steps = summary.steps || report?.steps || 0;
      const startedAt = candidate.startedAt ?? batch.createdAt;
      const finishedAt = candidate.finishedAt;
      const durationMs = startedAt && finishedAt
        ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))
        : undefined;
      const gates = report?.verify?.gates
        ? Object.fromEntries(
            Object.entries(report.verify.gates).map(([name, gate]) => [name, String(gate?.status ?? 'unknown')]),
          )
        : undefined;

      rounds.push({
        id: batchId,
        roundId,
        ...(batch.requestId ? { requestId: batch.requestId } : {}),
        prompt: String(batch.prompt ?? '').slice(0, 160),
        ...(batch.provider ? { provider: batch.provider } : {}),
        ...(batch.skill ? { skill: batch.skill } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        steps,
        calls: summary.calls,
        ok: summary.ok,
        failed: summary.failed,
        okRate: summary.calls > 0 ? summary.ok / summary.calls : 0,
        finished: Boolean(finished),
        ...(reason ? { reason } : {}),
        firstChangeStep: summary.firstChangeStep,
        stepsPerChange: summary.effectiveWrites > 0
          ? Number((steps / summary.effectiveWrites).toFixed(1))
          : null,
        writes: summary.writes,
        effectiveWrites: summary.effectiveWrites,
        mirrorWrites: summary.mirrorWrites,
        files: [...summary.files.entries()].map(([path, stats]) => ({ path, ...stats })),
        added: [...summary.files.values()].reduce((total, stats) => total + stats.added, 0),
        removed: [...summary.files.values()].reduce((total, stats) => total + stats.removed, 0),
        compacts: summary.compacts,
        nudges: summary.nudges,
        guards: summary.guards,
        waste: summary.waste,
        ...(report?.usage ? { usage: report.usage } : {}),
        ...(gates ? { gates } : {}),
        ...(report?.missingMarkers ? { missingMarkers: report.missingMarkers.length } : {}),
      });
    }
  }

  const byToolMap = new Map<string, ToolStat>();
  const waste: Record<WasteKind, number> = Object.fromEntries(
    WASTE_KINDS.map((kind) => [kind, 0]),
  ) as Record<WasteKind, number>;
  const outcomes: Record<string, number> = {};
  const requestMap = new Map<string, AgentMetrics['byRequest'][number]>();

  for (const round of rounds) {
    for (const kind of WASTE_KINDS) waste[kind] += round.waste[kind] ?? 0;
    const outcome = round.finished ? 'finished' : (round.reason ?? 'unknown');
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    const key = round.requestId ?? '(no request)';
    const entry = requestMap.get(key) ?? {
      requestId: key,
      title: round.prompt.replace(/\s+/g, ' ').slice(0, 40),
      rounds: 0,
      steps: 0,
      finished: 0,
      outcomes: [],
    };
    entry.rounds += 1;
    entry.steps += round.steps;
    if (round.finished) entry.finished += 1;
    entry.outcomes.push(outcome);
    requestMap.set(key, entry);
  }

  // 工具级统计：把每一轮的同名工具并起来。事件已在上一段读进 roundEvents，不再重读文件。
  for (const round of rounds) {
    const events = roundEvents.get(round.roundId) ?? [];
    for (const event of events) {
      if (event.type !== 'tool/result') continue;
      const tool = String(event.tool ?? 'tool');
      const stat = byToolMap.get(tool) ?? { tool, calls: 0, ok: 0, failed: 0, okRate: 0, waste: {} };
      stat.calls += 1;
      if (event.ok === false) {
        stat.failed += 1;
        const kind = classifyFailure(tool, String(event.content ?? ''));
        stat.waste[kind] = (stat.waste[kind] ?? 0) + 1;
      } else {
        stat.ok += 1;
      }
      byToolMap.set(tool, stat);
    }
  }
  const byTool = [...byToolMap.values()]
    .map((stat) => ({ ...stat, okRate: stat.calls > 0 ? stat.ok / stat.calls : 0 }))
    .sort((left, right) => right.calls - left.calls);

  const totalCalls = rounds.reduce((total, round) => total + round.calls, 0);
  const totalOk = rounds.reduce((total, round) => total + round.ok, 0);

  return {
    root,
    rounds,
    totals: {
      rounds: rounds.length,
      steps: rounds.reduce((total, round) => total + round.steps, 0),
      calls: totalCalls,
      ok: totalOk,
      failed: rounds.reduce((total, round) => total + round.failed, 0),
      okRate: totalCalls > 0 ? totalOk / totalCalls : 0,
      finished: rounds.filter((round) => round.finished).length,
      gatesPassed: rounds.filter((round) => round.gates
        && Object.values(round.gates).length > 0
        && Object.values(round.gates).every((status) => status === 'pass')).length,
      missingMarkers: rounds.reduce((total, round) => total + (round.missingMarkers ?? 0), 0),
      effectiveWrites: rounds.reduce((total, round) => total + round.effectiveWrites, 0),
      mirrorWrites: rounds.reduce((total, round) => total + round.mirrorWrites, 0),
      files: new Set(rounds.flatMap((round) => round.files.map((file) => file.path))).size,
      added: rounds.reduce((total, round) => total + round.added, 0),
      removed: rounds.reduce((total, round) => total + round.removed, 0),
    },
    outcomes,
    byTool,
    waste,
    byRequest: [...requestMap.values()].sort((left, right) => right.steps - left.steps),
  };
}

export interface Finding {
  severity: 'high' | 'medium' | 'low';
  title: string;
  evidence: string;
  action: string;
}

const percent = (value: number): string => `${Math.round(value * 100)}%`;
const seconds = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`);

/**
 * 数字 → 结论。
 *
 * 阈值不是拍脑袋：它们来自实跑分布（成功率 68%、空转 41% 的那一轮是"明显坏了"），
 * 定在这里是为了下次不用人肉再看一遍 669 条调用。
 */
export function diagnoseAgentMetrics(metrics: AgentMetrics): Finding[] {
  const findings: Finding[] = [];
  const { totals, waste, outcomes } = metrics;
  if (totals.rounds === 0) return findings;

  if (totals.mirrorWrites > 0) {
    findings.push({
      severity: 'high',
      title: '有写入落在工具链镜像目录，对游戏零影响',
      evidence: `${totals.mirrorWrites} 次写进 .gamedream/（共 ${totals.mirrorWrites + totals.effectiveWrites} 次写入）`,
      action: '写工具已拒绝镜像路径；如果仍出现，检查是否有工具绕过了 mirrorWriteDenied。',
    });
  }

  const wasteTotal = Object.values(waste).reduce((total, count) => total + count, 0);
  if (totals.calls > 0 && wasteTotal / totals.calls > 0.25) {
    const top = (Object.entries(waste) as Array<[WasteKind, number]>)
      .filter(([, count]) => count > 0)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 3)
      .map(([kind, count]) => `${WASTE_LABEL[kind]} ${count}`)
      .join('、');
    findings.push({
      severity: 'high',
      title: '工具调用有大量无效重试',
      evidence: `失败 ${totals.failed}/${totals.calls}（${percent(totals.failed / totals.calls)}），主要是 ${top}`,
      action: '优先修"错误信息不可操作"的那一类：路径不存在要给候选，重试要给替代方案。',
    });
  }

  if (waste.missingPath > 0) {
    findings.push({
      severity: 'medium',
      title: '模型在猜路径',
      evidence: `${waste.missingPath} 次读到不存在的路径`,
      action: '错误信息里带最近候选路径；系统提示要求不确定时先 list_files。',
    });
  }

  const stalled = outcomes.stalled ?? 0;
  if (stalled > 0) {
    findings.push({
      severity: 'medium',
      title: '有轮次在空转（连续多步没有改动文件）',
      evidence: `${stalled} 轮 stalled，占 ${percent(stalled / totals.rounds)}`,
      action: '看这些轮的 firstChangeStep：迟迟不改文件说明需求描述里没有明确的可改文件。',
    });
  }

  const firstChanges = metrics.rounds
    .map((round) => round.firstChangeStep)
    .filter((step): step is number => typeof step === 'number');
  if (firstChanges.length > 0) {
    const average = firstChanges.reduce((total, step) => total + step, 0) / firstChanges.length;
    if (average > 12) {
      findings.push({
        severity: 'medium',
        title: '开始动手太晚',
        evidence: `平均第 ${Math.round(average)} 步才第一次改文件`,
        action: '把"先找文件、再改"写进任务模板，或在请求里直接点名要改的文件。',
      });
    }
  }

  const finishRate = totals.finished / totals.rounds;
  if (finishRate < 0.5) {
    findings.push({
      severity: 'high',
      title: '收工率偏低',
      evidence: `${totals.finished}/${totals.rounds} 轮跑到 finish`,
      action: '先看失败轮次的 verify 闸门与缺的标记：验收口径不清时，模型会一直试探而不是收工。',
    });
  }

  const repeated = metrics.byRequest.filter((request) => request.rounds > 1);
  if (repeated.length > 0) {
    const worst = repeated.sort((left, right) => right.rounds - left.rounds)[0];
    findings.push({
      severity: 'medium',
      title: '同一条需求反复重跑',
      evidence: `${repeated.length} 条需求跑过不止一轮；最多的一条跑了 ${worst.rounds} 轮、共 ${worst.steps} 步`,
      action: '重跑要带上一轮的改动与停止原因（已实装），否则每轮都在从头探索。',
    });
  }

  const compactHeavy = metrics.rounds.filter((round) => round.compacts >= 5);
  if (compactHeavy.length > 0) {
    findings.push({
      severity: 'low',
      title: '上下文反复压缩',
      evidence: `${compactHeavy.length} 轮压缩 ≥5 次（最多 ${Math.max(...compactHeavy.map((round) => round.compacts))} 次）`,
      action: '压缩已保留工作日志；若仍频繁，说明单轮塞了太多文件，考虑拆需求。',
    });
  }

  return findings.sort((left, right) => {
    const rank = { high: 0, medium: 1, low: 2 } as const;
    return rank[left.severity] - rank[right.severity];
  });
}

export function formatAgentMetrics(metrics: AgentMetrics): string {
  const { totals, byTool, waste, outcomes } = metrics;
  const lines: string[] = [];
  const bar = (value: number, width = 12): string => {
    const filled = Math.round(Math.max(0, Math.min(1, value)) * width);
    return `${'█'.repeat(filled)}${'·'.repeat(width - filled)}`;
  };

  /** 一条基线：用来比较"改了之后是不是真的变好了" */
  const summarize = (rounds: RoundMetrics[]) => {
    const calls = rounds.reduce((total, round) => total + round.calls, 0);
    const ok = rounds.reduce((total, round) => total + round.ok, 0);
    const failed = rounds.reduce((total, round) => total + round.failed, 0);
    const writes = rounds.reduce((total, round) => total + round.effectiveWrites, 0);
    const firstChanges = rounds
      .map((round) => round.firstChangeStep)
      .filter((step): step is number => typeof step === 'number');
    const steps = rounds.reduce((total, round) => total + round.steps, 0);
    return {
      rounds: rounds.length,
      calls,
      okRate: calls > 0 ? ok / calls : 0,
      wasteRate: calls > 0 ? failed / calls : 0,
      finishRate: rounds.length > 0 ? rounds.filter((round) => round.finished).length / rounds.length : 0,
      avgFirstChange: firstChanges.length > 0
        ? firstChanges.reduce((total, step) => total + step, 0) / firstChanges.length
        : null,
      stepsPerWrite: writes > 0 ? steps / writes : null,
    };
  };

  lines.push(`Agent 执行报告 · ${metrics.root}`);
  lines.push('='.repeat(64));
  lines.push(
    `轮次 ${totals.rounds} · 步数 ${totals.steps} · 调用 ${totals.calls} · 成功 ${percent(totals.okRate)} ${bar(totals.okRate)}`,
  );
  lines.push(
    `收工 ${totals.finished}/${totals.rounds} · 有效写入 ${totals.effectiveWrites} 次（镜像 ${totals.mirrorWrites}）`
    + ` · 改动 ${totals.files} 个文件 (+${totals.added} −${totals.removed})`,
  );
  lines.push(`结局：${Object.entries(outcomes).map(([name, count]) => `${name} ${count}`).join(' · ') || '—'}`);
  lines.push(
    `验收：闸门全过 ${totals.gatesPassed}/${totals.rounds} 轮`
    + ` · 累计缺标记 ${totals.missingMarkers} 个（跑通了才算交付，跑完不算）`,
  );

  // 趋势：改提示词/改工具之后，最常问的是"到底好没好"。
  // 前后两段用同一套口径比，比看单轮更可信（单轮有运气成分）。
  if (metrics.rounds.length >= 4) {
    const half = Math.floor(metrics.rounds.length / 2);
    const before = summarize(metrics.rounds.slice(0, half));
    const after = summarize(metrics.rounds.slice(half));
    const delta = (left: number, right: number): string => {
      const diff = Math.round((right - left) * 100);
      if (diff === 0) return '=';
      return `${diff > 0 ? '+' : ''}${diff}pt`;
    };
    lines.push('');
    lines.push(
      `趋势（前 ${before.rounds} 轮 ${before.calls} 次调用 → 后 ${after.rounds} 轮 ${after.calls} 次调用）`,
    );
    lines.push(
      `  成功率   ${percent(before.okRate)} → ${percent(after.okRate)}  ${delta(before.okRate, after.okRate)}`
      + `    空转 ${percent(before.wasteRate)} → ${percent(after.wasteRate)}`,
    );
    lines.push(
      `  收工率   ${percent(before.finishRate)} → ${percent(after.finishRate)}`
      + `    首改步数 ${before.avgFirstChange === null ? '—' : Math.round(before.avgFirstChange)}`
      + ` → ${after.avgFirstChange === null ? '—' : Math.round(after.avgFirstChange)}`
      + `    步/次写入 ${before.stepsPerWrite === null ? '—' : before.stepsPerWrite.toFixed(1)}`
      + ` → ${after.stepsPerWrite === null ? '—' : after.stepsPerWrite.toFixed(1)}`,
    );
  }

  lines.push('');
  lines.push('工具成功率');
  for (const stat of byTool.slice(0, 12)) {
    const wasteNote = Object.entries(stat.waste)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 2)
      .map(([kind, count]) => `${WASTE_LABEL[kind as WasteKind]} ${count}`)
      .join('，');
    lines.push(
      `  ${stat.tool.padEnd(14)} ${String(stat.calls).padStart(4)} 次  ${percent(stat.okRate).padStart(4)}  `
      + `${bar(stat.okRate)}${wasteNote ? `  ${wasteNote}` : ''}`,
    );
  }

  const wasteTotal = Object.values(waste).reduce((total, count) => total + count, 0);
  if (wasteTotal > 0) {
    lines.push('');
    lines.push(`空转构成（共 ${wasteTotal} 次失败）`);
    for (const [kind, count] of (Object.entries(waste) as Array<[WasteKind, number]>)
      .filter(([, count]) => count > 0)
      .sort((left, right) => right[1] - left[1])) {
      lines.push(`  ${WASTE_LABEL[kind].padEnd(10)} ${String(count).padStart(4)}`);
    }
  }

  lines.push('');
  lines.push('逐轮');
  for (const round of metrics.rounds) {
    const duration = round.durationMs ? ` ${seconds(round.durationMs)}` : '';
    const outcome = round.finished ? 'finished' : round.reason ?? 'unknown';
    const rate = round.calls > 0 ? percent(round.okRate).padStart(4) : '   —';
    lines.push(
      `  ${round.roundId.slice(-14).padEnd(15)} ${String(round.steps).padStart(4)} 步  `
      + `${rate}  ${outcome.padEnd(10)}`
      + ` 首改 ${round.firstChangeStep ?? '—'} 步  文件 ${round.files.length}  (+${round.added} −${round.removed})`
      + (round.gates
        ? ` 闸门 ${Object.values(round.gates).filter((status) => status === 'pass').length}/${Object.values(round.gates).length}`
        : '')
      + (round.missingMarkers ? ` 缺 ${round.missingMarkers} 标` : '')
      + duration,
    );
  }

  if (metrics.byRequest.length > 0) {
    lines.push('');
    lines.push('按需求');
    for (const request of metrics.byRequest.slice(0, 8)) {
      lines.push(
        `  ${request.requestId.slice(-12).padEnd(13)} ${request.rounds} 轮 / ${request.steps} 步`
        + `  成 ${request.finished}  ${request.title}`,
      );
    }
  }

  const findings = diagnoseAgentMetrics(metrics);
  if (findings.length > 0) {
    lines.push('');
    lines.push('诊断（按严重度）');
    for (const finding of findings) {
      const mark = finding.severity === 'high' ? '!!' : finding.severity === 'medium' ? '!' : '·';
      lines.push(`  ${mark} ${finding.title}`);
      lines.push(`     证据：${finding.evidence}`);
      lines.push(`     处置：${finding.action}`);
    }
  }
  return lines.join('\n');
}
