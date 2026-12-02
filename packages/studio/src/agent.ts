import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { copyPath } from '@gamedream/core';
import { checkScript, detectGodot } from '@gamedream/godot';
import { isMirrorPath } from '@gamedream/agent';
import { readRound, sessionFileFor, writeRoundMeta } from './sessions.js';

export type AgentRunStatus =
  | 'queued'
  | 'running'
  | 'awaiting-approval'
  | 'finished'
  | 'budget-exceeded'
  | 'failed'
  | 'canceled';
export type AgentApprovalStatus = 'pending' | 'allowed' | 'denied';
export type AgentToolMode = 'allow' | 'ask' | 'deny';

export const AGENT_POLICY_TOOLS = [
  'scaffold',
  'compose',
  'read_skill',
  'read_file',
  'write_file',
  'list_files',
  'check_script',
  'mcp',
  'verify',
  'playtest',
  'finish',
] as const;

export interface AgentPolicyRule {
  tool: string;
  mode: AgentToolMode;
  arg?: string;
  prefix?: string;
  reason?: string;
}

export interface AgentPolicy {
  default?: AgentToolMode;
  tools?: Record<string, AgentToolMode>;
  rules?: AgentPolicyRule[];
}

export interface AgentEvent {
  seq: number;
  at: string;
  type: string;
  runId?: string;
  [key: string]: unknown;
}

export interface AgentApproval {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  createdAt: string;
  status: AgentApprovalStatus;
  reason?: string;
}

export interface AgentBackup {
  path: string;
  runId: string;
  createdAt: string;
  entries: string[];
}

export interface AgentFileDiff {
  path: string;
  status: 'added' | 'modified' | 'unchanged';
}

export interface AgentDiff {
  runId: string;
  counts: {
    added: number;
    modified: number;
    unchanged: number;
  };
  files: AgentFileDiff[];
}

export interface AgentUsage {
  calls?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

export interface AgentBudgetExceeded {
  kind: 'total-tokens' | 'prompt-tokens' | 'cost';
  limit: number;
  used: number;
}

export interface AgentReport {
  finished?: boolean;
  steps?: number;
  /** finished / stalled / max-steps / budget / stopped */
  reason?: string;
  actions?: string[];
  missingMarkers?: string[];
  provider?: string;
  outDir?: string;
  usage?: AgentUsage;
  budgetExceeded?: AgentBudgetExceeded;
  verify?: {
    gates?: Record<string, { status?: string; message?: string }>;
  };
  [key: string]: unknown;
}

export interface AgentInterruptedCheck {
  at: string;
  /**
   * pass = 这一轮改过的脚本都还能解析；fail = 有脚本坏了；
   * none = 这一轮没改到脚本；unknown = 检查没跑成（没装 Godot / 进程起不来）。
   */
  status: 'pass' | 'fail' | 'none' | 'unknown';
  checked: string[];
  /** 只写了 begin 没有 end 的写入：被 kill 打断，可能只写了一半 */
  pendingWrites?: string[];
  message: string;
}

export interface AgentRun {
  id: string;
  index: number;
  count: number;
  outDir: string;
  eventsFile: string;
  approvalDir: string;
  startedAt: string;
  finishedAt?: string;
  status: AgentRunStatus;
  events: AgentEvent[];
  /** 事件总数（轮询快照里 events 只是最近一段，用它显示"共 N 步"） */
  eventCount?: number;
  approvals: AgentApproval[];
  report?: AgentReport;
  error?: string;
  score?: number;
  exitCode?: number;
  pid?: number;
  log?: string;
  /**
   * 被取消之后的一次静态检查。
   *
   * 取消不是"回到刚才"：进程被 kill 时可能正写到一半，项目就停在那儿了。
   * 界面必须说清楚这一点，否则用户会以为只是"没做完"，继续在坏项目上改。
   */
  interrupted?: AgentInterruptedCheck;
}

/**
 * 步数**熔断**，不是业务上限。
 *
 * 判环交给 LoopGuard（同参重复 / 周期环 / 无进展注入）；这个值只防止代码 bug
 * 造成真死循环把额度烧光，正常任务不该跑到这里。
 *
 * 曾经是 24（"读 → 改 → 验 → 修一次"的经验值），而 CLI 早就放宽到 400——
 * 但 Studio 这边没跟着改，还在 `Math.min(64, …)` 上又收紧一次。结果：CLI 里能跑
 * 完的任务，在 Studio 里 24 步就断，用户看到"步数用尽 · 未完成"。
 * 两个值必须一致，`packages/cli/test/agent-budget.test.ts` 盯着这件事。
 */
export const DEFAULT_MAX_STEPS = 400;

/** 调用方显式要求时的上限：比默认高可以，但不能无限 */
const MAX_STEP_CEILING = 2000;

export interface AgentBatch {
  id: string;
  prompt: string;
  provider: string;
  skill: string;
  createdAt: string;
  finishedAt?: string;
  status: AgentRunStatus;
  candidates: AgentRun[];
  selectedRunId?: string;
  appliedRunId?: string;
  maxSteps?: number;
  maxTokens?: number;
  maxPromptTokens?: number;
  maxCostUsd?: number;
  approvalTools?: string[];
  resume?: boolean;
  retryOf?: string;
  lastBackup?: AgentBackup;
  permissions?: string;
  /** 这一批是为哪条需求跑的：会话文件按需求归档要靠它 */
  requestId?: string;
}

interface AgentStartInput {
  prompt: string;
  requestId?: string;
  provider?: string;
  skill?: string;
  maxSteps?: number;
  candidates?: number;
  resume?: boolean;
  approvalTools?: string[];
  maxTokens?: number;
  maxPromptTokens?: number;
  maxCostUsd?: number;
}

interface AgentManagerOptions {
  root: string;
  cliEntry?: string;
  env?: NodeJS.ProcessEnv;
  provider?: 'auto' | 'fake' | 'openai';
  /** 一批第一次进入终态时调用一次 */
  onBatchEnd?: (batch: AgentBatch) => void;
}

/**
 * 失败原因要说人话。
 *
 * 以前一律写 "agent finished without a passing verification"——用户看到这句话
 * 不知道是步子不够、还是验收没过、还是缺标记，只能猜。
 */
function describeFailure(report: AgentReport | undefined, maxSteps?: number): string {
  const steps = report?.steps ?? 0;
  // 空转早停要先说清楚：它和"步数用尽"是两种病，治法不一样
  if (report?.reason === 'stalled') {
    return `原地打转：连续多步没有拿到新信息（第 ${steps} 步停下）`;
  }
  if (report?.reason === 'no-write') {
    return `只看不改：读了很久没动一行代码（第 ${steps} 步停下）`;
  }
  if (maxSteps && steps >= maxSteps) {
    return `步数熔断：${steps}/${maxSteps} 步用完还没收工`;
  }
  const gates = report?.verify?.gates ?? {};
  const failed = Object.entries(gates)
    .filter(([, gate]) => gate?.status === 'fail')
    .map(([name]) => name);
  if (failed.length > 0) return `验收未通过：${failed.join(', ')}`;
  const missing = report?.missingMarkers ?? [];
  if (missing.length > 0) return `还缺标记：${missing.slice(0, 3).join(', ')}`;
  return 'agent 提前收工，验收没有通过';
}

const SKIP_APPLY = new Set([
  '.git',
  '.gamedream',
  'node_modules',
  'Library',
  'Temp',
  'obj',
  'dist',
  'build',
  '.env',
]);

function clampCandidates(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.max(1, Math.min(3, Math.trunc(number)));
}

function scoreReport(report: AgentReport | undefined): number | undefined {
  if (!report) return undefined;
  const gates = report.verify?.gates ?? {};
  const gateScore =
    (gates.G1?.status === 'pass' ? 100 : 0) +
    (gates.G2?.status === 'pass' ? 100 : 0) +
    (gates.G3?.status === 'pass' ? 100 : 0);
  const colors = Number(/(\d+) colors/.exec(gates.G6?.message ?? '')?.[1] ?? 0);
  return (report.finished ? 1000 : 0) +
    ((report.missingMarkers?.length ?? 0) === 0 ? 100 : 0) +
    gateScore +
    colors;
}

/**
 * 这些写工具的 args.path 就是"一个具体文件"，取消后能按路径复查。
 * scaffold/compose 一次生成一堆文件、删文件不是"写坏"，都不在这里。
 */
const PATH_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'patch', 'apply_patch']);

/** 轮询快照里每轮只带最近这么多事件（全量在会话记录里） */
const LIVE_EVENT_WINDOW = 60;
/** 快照里最多回几批（更老的批次去 /api/agent/batches/<id> 翻） */
const MAX_BATCHES_IN_SNAPSHOT = 8;

/**
 * 轮询用的单事件压缩：只留界面要画的那几个字段，正文压到 400 字。
 * 完整事件（含工具输出）在 `sessions/<run>.jsonl` 里，需要时按批次去读。
 */
export function compactEventForPoll(event: AgentEvent): AgentEvent {
  const keep: AgentEvent = { seq: event.seq, at: event.at, type: event.type };
  for (const key of [
    'tool', 'ok', 'kind', 'id', 'name', 'status',
    // 启动参数：都不大，但排查时最先需要
    'artDir', 'sessionOut', 'maxSteps', 'provider', 'skill',
  ] as const) {
    if (event[key] !== undefined) keep[key] = event[key];
  }
  for (const key of ['content', 'output', 'error', 'message', 'text', 'prompt'] as const) {
    const value = event[key];
    if (typeof value === 'string' && value) keep[key] = value.length > 400 ? `${value.slice(0, 400)}…` : value;
  }
  if (event.event && typeof event.event === 'object') {
    const inner = event.event as { type?: string; content?: string };
    keep.event = {
      ...(inner.type ? { type: inner.type } : {}),
      ...(typeof inner.content === 'string' ? { content: inner.content.slice(0, 400) } : {}),
    };
  }
  return keep;
}

/** 事件里最容易爆的字段：工具输出整段塞进来，一步就是几十 KB */
const EVENT_TEXT_LIMIT = 8_000;

/**
 * 把事件里的大段文本截断。
 *
 * 会话文件（.jsonl）留着全文，界面上要看的是"这一步干了什么"，不是 40KB 的
 * 文件内容。不截断的话，一次跑几百步的事件列表能吃掉上 GB 内存——studio 就是
 * 这么在 27 分钟后 OOM 的（4GB heap）。
 */
export function trimAgentEvent(event: AgentEvent): AgentEvent {
  const trimmed: AgentEvent = { ...event };
  for (const key of ['content', 'output', 'error', 'stdout', 'stderr'] as const) {
    const value = trimmed[key];
    if (typeof value === 'string' && value.length > EVENT_TEXT_LIMIT) {
      trimmed[key] = `${value.slice(0, EVENT_TEXT_LIMIT)}\n…（已截断，完整内容见会话记录）`;
    }
  }
  return trimmed;
}

/** 全量读：只在冷启动（从 batch.json 恢复）和 kill 时取 seq 用，不在轮询路径上 */
function readEvents(file: string): AgentEvent[] {
  const cursor: EventCursor = { offset: 0 };
  return readEventTail(file, cursor);
}

export interface EventCursor {
  /** 已经读到文件的第几个字节 */
  offset: number;
}

/**
 * 增量读事件文件。
 *
 * 以前每 300ms 把整个 .jsonl 读一遍、逐行 JSON.parse——跑到几百步时这个文件有
 * 好几 MB，等于每秒解析十几次全量，堆就下不来了。现在按字节偏移只读新追加的部分，
 * 并且只认完整的行（子进程可能正写到一半）。
 */
export function readEventTail(file: string, cursor: EventCursor): AgentEvent[] {
  if (!existsSync(file)) return [];
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return [];
  }
  if (size < cursor.offset) cursor.offset = 0;
  if (size === cursor.offset) return [];

  let text = '';
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(size - cursor.offset);
    readSync(fd, buffer, 0, buffer.length, cursor.offset);
    text = buffer.toString('utf8');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  const lastBreak = text.lastIndexOf('\n');
  if (lastBreak < 0) return [];
  cursor.offset += Buffer.byteLength(text.slice(0, lastBreak + 1), 'utf8');

  const events: AgentEvent[] = [];
  for (const line of text.slice(0, lastBreak).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as AgentEvent;
      if (typeof parsed.seq === 'number' && typeof parsed.type === 'string') {
        events.push(trimAgentEvent(parsed));
      }
    } catch {
      // 半行/坏行跳过，下一轮再读
    }
  }
  return events.sort((left, right) => left.seq - right.seq);
}

function approvalsFromEvents(events: AgentEvent[]): AgentApproval[] {
  const approvals = new Map<string, AgentApproval>();
  for (const event of events) {
    if (event.type === 'approval/request') {
      const id = String(event.id ?? '');
      if (!id) continue;
      approvals.set(id, {
        id,
        tool: String(event.tool ?? 'tool'),
        args:
          typeof event.args === 'object' && event.args !== null
            ? (event.args as Record<string, unknown>)
            : {},
        createdAt: event.at,
        status: 'pending',
      });
    } else if (event.type === 'approval/decision') {
      const approval = approvals.get(String(event.id ?? ''));
      if (!approval) continue;
      approval.status = event.allowed === true ? 'allowed' : 'denied';
      if (typeof event.reason === 'string') approval.reason = event.reason;
    }
  }
  return [...approvals.values()];
}

function batchStatus(candidates: AgentRun[]): AgentRunStatus {
  if (candidates.length > 0 && candidates.every((run) => run.status === 'queued')) return 'queued';
  if (candidates.some((run) => run.status === 'awaiting-approval')) return 'awaiting-approval';
  if (candidates.some((run) => run.status === 'running')) return 'running';
  if (candidates.length > 0 && candidates.every((run) => run.status === 'finished')) return 'finished';
  if (candidates.some((run) => run.status === 'budget-exceeded')) return 'budget-exceeded';
  if (candidates.some((run) => run.status === 'failed')) return 'failed';
  if (candidates.some((run) => run.status === 'canceled')) return 'canceled';
  return 'running';
}

function optionalTokenLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return undefined;
  return Math.trunc(number);
}

function optionalCostLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return undefined;
  return number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 进程还活着吗。
 *
 * 用 `process.kill(pid, 0)`（只发信号 0，不真的杀）：比去问系统命令便宜得多，
 * 也不受平台差异影响。studio 崩溃重启后靠它把"写着 running、子进程早没了"的
 * 批次标成失败，避免页面永远显示进行中。
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程在，只是没权限；ESRCH 才是真的没了
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function processCommandLine(pid: number): string | undefined {
  try {
    if (process.platform === 'win32') {
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: 'utf8', timeout: 5000, windowsHide: true },
      );
      return result.stdout?.trim() || undefined;
    }
    if (process.platform === 'linux') {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    }
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 5000,
    });
    return result.stdout?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function killPidTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], {
      timeout: 10_000,
      windowsHide: true,
    });
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // The process may have exited between the identity check and kill.
    }
  }
}

function listCandidateFiles(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (SKIP_APPLY.has(entry.name)) continue;
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listCandidateFiles(join(root, entry.name), relativePath));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files;
}

/**
 * 重跑时把上一轮**已经做过的事**带过去。
 *
 * 现场最贵的一次重复劳动：同一条"接入竞技场场景"的需求跑了 6 轮，每轮都从零探索，
 * 于是 `modules/system.survivor/src/` 里并排躺着 arena.gd、arena_stage.gd、
 * arena_world_loader.gd、arena_level_loader.gd、arena_scene_loader.gd、
 * arena_scene_runtime.gd —— 六个文件各做了一半，谁也没接完。
 *
 * 这不是模型不会做，是它压根不知道上一轮已经建过东西：prompt 一模一样，
 * session 也不复用。所以重跑前把事实写进 prompt：改了哪些文件、上一轮为什么停。
 */
export function previousRoundHandoff(root: string, batch: AgentBatch): string {
  const run = [...batch.candidates]
    .reverse()
    .find((candidate) => existsSync(sessionFileFor(root, candidate.id)));
  if (!run) return '';
  let transcript;
  try {
    transcript = readRound(root, run.id, 800);
  } catch {
    return '';
  }
  const changed = new Map<string, { added: number; removed: number }>();
  let lastGate = '';
  /** 写到工具链镜像的次数：那些改动没有生效，混进"已改文件"里会把下一轮带偏 */
  let mirrorWrites = 0;
  for (const entry of transcript.entries) {
    if (entry.kind !== 'tool' || !entry.detail) continue;
    if (entry.tool === 'write_file' || entry.tool === 'edit_file') {
      // 镜像里的写入不生效（compose 会覆盖、游戏不读）。列出来等于教下一轮去改那些文件——
      // 现场就是这么被带偏的：交接写了 6 个 .gamedream/ 路径，它第 1 步就去 list 镜像目录。
      if (isMirrorPath(entry.detail)) {
        mirrorWrites += 1;
        continue;
      }
      const current = changed.get(entry.detail) ?? { added: 0, removed: 0 };
      current.added += entry.added ?? 0;
      current.removed += entry.removed ?? 0;
      changed.set(entry.detail, current);
    } else if (entry.ok && (entry.tool === 'verify' || entry.tool === 'run_game')) {
      lastGate = `${entry.tool}: ${String(entry.text ?? '').split('\n')[0].slice(0, 160)}`;
    }
  }
  const reason = transcript.turn?.reason;
  if (changed.size === 0 && !reason) return '';
  const lines = [
    '',
    '---',
    '上一轮已经做了什么（同一条需求的上一轮，**先看这一段再动手**）：',
  ];
  if (changed.size > 0) {
    lines.push('这一轮之前已经改过这些文件，它们就在项目里，接着改它们，不要新建同类文件：');
    for (const [path, stats] of [...changed.entries()].slice(-12)) {
      lines.push(`- ${path}  (+${stats.added} −${stats.removed})`);
    }
  } else {
    lines.push('上一轮没有产生任何有效的文件改动。');
  }
  if (mirrorWrites > 0) {
    lines.push(
      `上一轮还有 ${mirrorWrites} 次写入落在 .gamedream/（工具链镜像），**没有生效**：`
      + '不要照着那里改，游戏读的是 modules/ 与 game/ 下的文件。',
    );
  }
  if (lastGate) lines.push(`上一轮最后一次验收输出：${lastGate}`);
  if (reason) {
    lines.push(
      reason === 'stalled'
        ? '上一轮因为"连续多步没有改动文件"被提前结束：它卡在反复读取、找不到正确路径上。'
        : reason === 'max-steps'
          ? '上一轮把步数用完了还没收工：说明它一直在探索/试探，没有落到具体文件的修改上。'
          : `上一轮结束原因：${reason}。`,
    );
  }
  lines.push(
    '这一轮的要求：先 list_files 看清已有文件（尤其是上面这些），再对其中一个文件做一次具体修改；'
    + '路径不确定时用 list_files 而不是猜。',
    '上一轮花了大量步数在读：这一轮**读够就动手**，用 grep/outline 定位，不要再整篇通读。',
  );
  return lines.join('\n');
}

export class AgentManager {
  private readonly root: string;
  private readonly cliEntry?: string;
  private env: NodeJS.ProcessEnv;
  private defaultProvider: 'auto' | 'fake' | 'openai';
  private readonly children = new Map<string, ChildProcess>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly batches = new Map<string, AgentBatch>();
  private readonly listeners = new Set<() => void>();
  private readonly queue: string[] = [];
  /** 每个 run 的事件文件读取偏移（增量读，见 readEventTail） */
  private readonly eventCursors = new Map<string, { offset: number }>();
  /** 每个 run 这一轮真的写成功的脚本（相对路径）：取消后要逐个复查语法 */
  private readonly writtenScripts = new Map<string, Set<string>>();
  /** 已经开始、还没结束的写入：被 kill 时它们就是"可能只写了一半"的那几笔 */
  private readonly pendingWrites = new Map<string, Set<string>>();
  /** 写入调用与结果的对应关系（tool/end 不带 args，只能按顺序兑回来） */
  private readonly writeQueue = new Map<string, string[]>();
  private activeBatchId?: string;
  /** 一批刚进入终态时通知外面（服务端据此把需求状态从 running 改回去） */
  private readonly onBatchEnd?: (batch: AgentBatch) => void;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  constructor(options: AgentManagerOptions) {
    this.root = resolve(options.root);
    this.cliEntry = options.cliEntry;
    this.env = { ...(options.env ?? {}) };
    this.defaultProvider = options.provider ?? 'auto';
    this.onBatchEnd = options.onBatchEnd;
    this.loadBatches();
    this.recoverInterrupted();
  }

  setEnv(env: NodeJS.ProcessEnv): void {
    this.env = { ...env };
  }

  setDefaultProvider(provider: 'auto' | 'fake' | 'openai'): void {
    this.defaultProvider = provider;
  }

  /**
   * 页面轮询用的快照。
   *
   * **必须压缩**：一开始直接把整个 AgentBatch 序列化，一次响应 22MB（好几批、
   * 每批几百个事件、每个事件带工具输出），前端每秒拉一次——studio 就是这样在
   * 一小时里把 4GB 堆吃完的。全量历史在会话记录里，这里只给最近一段。
   */
  list(): { active?: AgentBatch; queued: AgentBatch[]; batches: AgentBatch[] } {
    const compact = (batch: AgentBatch): AgentBatch => ({
      ...batch,
      candidates: batch.candidates.map((run) => ({
        ...run,
        eventCount: run.events.length,
        // 最近的这一段之外，把开跑那条也留着：里面是这一轮的启动参数
        // （art-dir、session 文件、步数上限），排查"到底用什么跑的"全靠它
        events: [
          ...run.events.slice(0, 1).filter((event) => event.type === 'run/start'),
          ...run.events.slice(-LIVE_EVENT_WINDOW),
        ]
          .filter((event, index, list) => list.findIndex((item) => item.seq === event.seq) === index)
          .map(compactEventForPoll),
      })),
    });
    const batches = [...this.batches.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, MAX_BATCHES_IN_SNAPSHOT);
    return {
      active: this.activeBatchId ? this.batches.get(this.activeBatchId) && compact(this.batches.get(this.activeBatchId)!) : undefined,
      queued: this.queue
        .map((id) => this.batches.get(id))
        .filter((batch): batch is AgentBatch => batch !== undefined)
        .map(compact),
      batches: batches.map(compact),
    };
  }

  get(id: string): AgentBatch | undefined {
    return this.batches.get(id);
  }

  getPolicy(): AgentPolicy {
    const path = this.policyPath();
    if (!existsSync(path)) return { default: 'allow', tools: { scaffold: 'ask', mcp: 'ask' } };
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as AgentPolicy;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  updatePolicy(tool: string, mode: AgentToolMode): AgentPolicy {
    if (!tool || !['allow', 'ask', 'deny'].includes(mode)) {
      throw new Error('invalid permission policy update');
    }
    const policy = this.getPolicy();
    policy.tools = { ...(policy.tools ?? {}), [tool]: mode };
    policy.default ??= 'allow';
    this.writePolicy(policy);
    return policy;
  }

  updateDefaultPolicy(mode: AgentToolMode): AgentPolicy {
    if (!['allow', 'ask', 'deny'].includes(mode)) {
      throw new Error('invalid permission policy update');
    }
    const policy = this.getPolicy();
    policy.default = mode;
    this.writePolicy(policy);
    return policy;
  }

  addPolicyRule(rule: AgentPolicyRule): AgentPolicy {
    if (
      !rule
      || typeof rule.tool !== 'string'
      || !rule.tool.trim()
      || !['allow', 'ask', 'deny'].includes(rule.mode)
      || (rule.arg !== undefined && typeof rule.arg !== 'string')
      || (rule.prefix !== undefined && typeof rule.prefix !== 'string')
    ) {
      throw new Error('invalid permission rule');
    }
    const policy = this.getPolicy();
    policy.rules = [...(policy.rules ?? []), {
      tool: rule.tool.trim(),
      mode: rule.mode,
      ...(rule.arg?.trim() ? { arg: rule.arg.trim() } : {}),
      ...(rule.prefix !== undefined ? { prefix: rule.prefix } : {}),
      ...(rule.reason?.trim() ? { reason: rule.reason.trim().slice(0, 300) } : {}),
    }];
    policy.default ??= 'allow';
    this.writePolicy(policy);
    return policy;
  }

  removePolicyRule(index: number): AgentPolicy {
    const policy = this.getPolicy();
    if (!Array.isArray(policy.rules) || !Number.isInteger(index) || index < 0 || index >= policy.rules.length) {
      throw new Error('permission rule not found');
    }
    policy.rules.splice(index, 1);
    this.writePolicy(policy);
    return policy;
  }

  private writePolicy(policy: AgentPolicy): void {
    const path = this.policyPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
    this.notify();
  }

  async start(input: AgentStartInput): Promise<AgentBatch> {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) throw new Error('prompt is required');
    if (prompt.length > 6000) throw new Error('prompt is limited to 6000 characters');
    if (!this.cliEntry) throw new Error('agent CLI entry is not configured');
    const count = clampCandidates(input.candidates);
    const maxSteps = Math.max(1, Math.min(MAX_STEP_CEILING, Number(input.maxSteps) || DEFAULT_MAX_STEPS));
    const maxTokens = optionalTokenLimit(input.maxTokens);
    const maxPromptTokens = optionalTokenLimit(input.maxPromptTokens);
    const maxCostUsd = optionalCostLimit(input.maxCostUsd);
    const policyPath = this.policyPath();
    const hasPolicy = existsSync(policyPath);
    const approvalTools = input.approvalTools ?? (hasPolicy ? [] : ['scaffold', 'mcp']);
    const id = `agent-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const batchRoot = this.batchRoot(id);
    mkdirSync(batchRoot, { recursive: true });
    const candidates: AgentRun[] = [];
    for (let index = 1; index <= count; index += 1) {
      const runDir = join(batchRoot, `candidate-${index}`);
      mkdirSync(runDir, { recursive: true });
      const run: AgentRun = {
        id: `${id}-${index}`,
        index,
        count,
        outDir: count === 1 ? this.root : join(runDir, 'project'),
        eventsFile: join(runDir, 'events.jsonl'),
        approvalDir: join(runDir, 'approvals'),
        startedAt: new Date().toISOString(),
        status: 'queued',
        events: [],
        approvals: [],
      };
      mkdirSync(run.approvalDir, { recursive: true });
      writeFileSync(run.eventsFile, '', 'utf8');
      candidates.push(run);
    }
    const batch: AgentBatch = {
      id,
      prompt,
      provider: input.provider === 'fake' || input.provider === 'openai'
        ? input.provider
        : this.defaultProvider,
      skill: input.skill?.trim() || 'survivor-demo',
      createdAt: new Date().toISOString(),
      status: 'queued',
      candidates,
      maxSteps,
      maxTokens,
      maxPromptTokens,
      maxCostUsd,
      approvalTools,
      resume: input.resume === true,
      permissions: hasPolicy ? policyPath : undefined,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    };
    this.batches.set(id, batch);
    this.queue.push(id);
    this.persist(batch);
    this.pumpQueue();
    this.notify();
    return batch;
  }

  approve(
    batchId: string,
    runId: string,
    approvalId: string,
    allowed: boolean,
    reason?: string,
  ): AgentApproval {
    const batch = this.batches.get(batchId);
    const run = batch?.candidates.find((candidate) => candidate.id === runId);
    const approval = run?.approvals.find((entry) => entry.id === approvalId);
    if (!batch || !run || !approval) throw new Error('approval request not found');
    if (approval.status !== 'pending') return approval;
    const file = join(run.approvalDir, `${approvalId}.decision.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ allowed, reason, decidedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    );
    approval.status = allowed ? 'allowed' : 'denied';
    if (reason) approval.reason = reason;
    this.persist(batch);
    this.notify();
    return approval;
  }

  async retry(batchId: string): Promise<AgentBatch> {
    const previous = this.batches.get(batchId);
    if (!previous) throw new Error('agent batch not found');
    if (!['failed', 'canceled', 'budget-exceeded'].includes(previous.status)) {
      throw new Error('only failed, canceled, or budget-exceeded batches can be retried');
    }
    /**
     * 老批次里存的 24 是被旧上限压过的，不是谁选的值——继承下去等于永远 24 步。
     * 只有明显高于旧上限的（调用方真的指定过）才沿用。
     */
    const LEGACY_CAPPED_STEPS = 64;
    const inheritedSteps = previous.maxSteps && previous.maxSteps > LEGACY_CAPPED_STEPS
      ? previous.maxSteps
      : undefined;
    // 上一轮的事实先写进 prompt：不这么做，重跑就是"同样的输入再赌一次"
    const handoff = previousRoundHandoff(this.root, previous);
    const room = Math.max(0, 6000 - previous.prompt.length);
    let prompt = previous.prompt;
    if (handoff) {
      const budget = Math.max(0, room - 1);
      const fitted = handoff.length <= budget
        ? handoff
        : handoff.slice(0, handoff.lastIndexOf('\n', budget) > 0 ? handoff.lastIndexOf('\n', budget) : budget);
      if (fitted.trim()) prompt = `${previous.prompt}\n${fitted}`;
    }
    const batch = await this.start({
      prompt,
      // 重跑属于同一条需求：不带这个，新的一轮不进需求的历史、结果条也读不到它
      ...(previous.requestId ? { requestId: previous.requestId } : {}),
      provider: previous.provider,
      skill: previous.skill,
      maxSteps: inheritedSteps,
      maxTokens: previous.maxTokens,
      maxPromptTokens: previous.maxPromptTokens,
      maxCostUsd: previous.maxCostUsd,
      approvalTools: previous.approvalTools,
      resume: false,
    });
    batch.retryOf = previous.id;
    this.persist(batch);
    this.notify();
    return batch;
  }

  cancel(batchId: string): AgentBatch {
    const batch = this.batches.get(batchId);
    if (!batch) throw new Error('agent batch not found');
    const queuedIndex = this.queue.indexOf(batchId);
    if (queuedIndex >= 0) this.queue.splice(queuedIndex, 1);
    const wasActive = this.activeBatchId === batchId;
    /** 跑过（不是排队时就取消）的轮次：等下要复查项目有没有被改坏 */
    const toInspect: AgentRun[] = [];
    for (const run of batch.candidates) {
      const child = this.children.get(run.id);
      const started = run.events.some((event) => event.type === 'run/start');
      if (child) this.kill(child);
      if (
        run.status === 'queued'
        || run.status === 'running'
        || run.status === 'awaiting-approval'
      ) {
        run.status = 'canceled';
        run.finishedAt = new Date().toISOString();
        run.events.push({
          seq: run.events.length + 1,
          at: new Date().toISOString(),
          type: 'run/canceled',
        });
        if (started) {
          // 进程刚被 kill，事件文件里可能还有最后一笔"开始了但没结束"的写入，
          // 先读干净再判——不然复查的就是一个已经过时的文件清单
          this.pullEvents(run);
          toInspect.push(run);
        }
      }
    }
    batch.status = 'canceled';
    batch.finishedAt = new Date().toISOString();
    if (wasActive) this.activeBatchId = undefined;
    this.persist(batch);
    this.notify();
    if (wasActive) this.pumpQueue();
    // 复查是异步的：取消要立刻返回，界面先显示"已停止"，几秒后补上语法结论
    for (const run of toInspect) void this.inspectInterrupted(batch, run);
    return batch;
  }

  diff(batchId: string, runId: string): AgentDiff {
    const batch = this.batches.get(batchId);
    const run = batch?.candidates.find((candidate) => candidate.id === runId);
    if (!batch || !run) throw new Error('agent candidate not found');
    if (resolve(run.outDir) === this.root) {
      return { runId, counts: { added: 0, modified: 0, unchanged: 0 }, files: [] };
    }
    const files: AgentFileDiff[] = [];
    for (const relativePath of listCandidateFiles(run.outDir)) {
      const candidateFile = join(run.outDir, relativePath);
      const currentFile = join(this.root, relativePath);
      let status: AgentFileDiff['status'] = 'added';
      if (existsSync(currentFile)) {
        const sameSize = statSync(candidateFile).size === statSync(currentFile).size;
        status = sameSize && readFileSync(candidateFile).equals(readFileSync(currentFile))
          ? 'unchanged'
          : 'modified';
      }
      files.push({ path: relativePath, status });
    }
    files.sort((left, right) => {
      const rank = { added: 0, modified: 1, unchanged: 2 };
      return rank[left.status] - rank[right.status] || left.path.localeCompare(right.path);
    });
    return {
      runId,
      counts: {
        added: files.filter((file) => file.status === 'added').length,
        modified: files.filter((file) => file.status === 'modified').length,
        unchanged: files.filter((file) => file.status === 'unchanged').length,
      },
      files,
    };
  }

  apply(batchId: string, runId: string): AgentBatch {
    const batch = this.batches.get(batchId);
    const run = batch?.candidates.find((candidate) => candidate.id === runId);
    if (!batch || !run) throw new Error('agent candidate not found');
    if (run.status !== 'finished') throw new Error('candidate is not finished');
    if (resolve(run.outDir) !== this.root) {
      batch.lastBackup = this.createBackup(batch, run);
      for (const entry of readdirSync(run.outDir)) {
        if (SKIP_APPLY.has(entry)) continue;
        copyPath(join(run.outDir, entry), join(this.root, entry));
      }
    }
    batch.selectedRunId = run.id;
    batch.appliedRunId = run.id;
    this.persist(batch);
    this.notify();
    return batch;
  }

  rollback(batchId: string): AgentBatch {
    const batch = this.batches.get(batchId);
    if (!batch) throw new Error('agent batch not found');
    const backup = batch.lastBackup;
    if (!backup) throw new Error('no applied candidate backup');
    for (const entry of backup.entries) {
      if (SKIP_APPLY.has(entry)) continue;
      const target = join(this.root, entry);
      rmSync(target, { recursive: true, force: true });
      const source = join(backup.path, entry);
      if (existsSync(source)) {
        copyPath(source, target);
      }
    }
    batch.lastBackup = undefined;
    batch.appliedRunId = undefined;
    this.persist(batch);
    this.notify();
    return batch;
  }

  deleteBatch(batchId: string): string[] {
    const batch = this.batches.get(batchId);
    if (!batch) throw new Error('agent batch not found');
    if (this.activeBatchId === batchId || ['running', 'awaiting-approval', 'queued'].includes(batch.status)) {
      throw new Error('cannot delete an active or queued batch');
    }
    rmSync(this.batchRoot(batch.id), { recursive: true, force: true });
    this.batches.delete(batch.id);
    this.queue.splice(0, this.queue.length, ...this.queue.filter((id) => id !== batch.id));
    this.notify();
    return [batch.id];
  }

  clearFinished(): string[] {
    const removed: string[] = [];
    for (const batch of [...this.batches.values()]) {
      if (batch.id === this.activeBatchId) continue;
      if (['running', 'awaiting-approval', 'queued'].includes(batch.status)) continue;
      rmSync(this.batchRoot(batch.id), { recursive: true, force: true });
      this.batches.delete(batch.id);
      removed.push(batch.id);
    }
    if (removed.length > 0) this.notify();
    return removed;
  }

  close(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    for (const child of this.children.values()) this.kill(child);
    this.children.clear();
    this.queue.length = 0;
  }

  private createBackup(batch: AgentBatch, run: AgentRun): AgentBackup {
    const directory = join(
      this.batchRoot(batch.id),
      'backups',
      `${Date.now()}-${run.id}`,
    );
    mkdirSync(directory, { recursive: true });
    const entries = readdirSync(run.outDir).filter((entry) => !SKIP_APPLY.has(entry));
    for (const entry of entries) {
      const source = join(this.root, entry);
      if (!existsSync(source)) continue;
      copyPath(source, join(directory, entry));
    }
    return {
      path: directory,
      runId: run.id,
      createdAt: new Date().toISOString(),
      entries,
    };
  }

  private spawn(
    batch: AgentBatch,
    run: AgentRun,
    input: AgentStartInput,
    eventSeqStart = 0,
  ): void {
    const splitPaths = (value: string | undefined): string[] => {
      if (!value) return [];
      return value.split(/[;,]/).map((entry) => entry.trim()).filter(Boolean);
    };
    const repoSkills = join(dirname(this.cliEntry as string), '..', '..', '..', 'skills');
    const skillsDirs = [...new Set([
      join(this.root, '.claude', 'skills'),
      join(this.root, '.commandcode', 'skills'),
      join(this.root, 'skills'),
      ...splitPaths(this.env.GAMEDREAM_SKILLS_DIRS),
      repoSkills,
    ].filter(Boolean))];
    const mcpConfigs = [
      ...splitPaths(this.env.GAMEDREAM_MCP_CONFIGS),
      join(this.root, '.mcp.json'),
      join(this.root, '.commandcode', 'mcp.json'),
    ].filter((path, index, all) => existsSync(path) && all.indexOf(path) === index);
    const maxSteps = Math.max(
      1,
      Math.min(MAX_STEP_CEILING, Number(input.maxSteps) || batch.maxSteps || DEFAULT_MAX_STEPS),
    );
    const maxTokens = optionalTokenLimit(input.maxTokens ?? batch.maxTokens);
    const maxPromptTokens = optionalTokenLimit(input.maxPromptTokens ?? batch.maxPromptTokens);
    const maxCostUsd = optionalCostLimit(input.maxCostUsd ?? batch.maxCostUsd);
    const approvalTools = input.approvalTools ?? batch.approvalTools ?? ['scaffold', 'mcp'];
    const permissions = batch.permissions;
    const args = [
      this.cliEntry as string,
      'develop',
      '--out',
      run.outDir,
      '--skills',
      skillsDirs.join(','),
      '--skill',
      batch.skill,
      '--provider',
      batch.provider,
      '--max-steps',
      String(maxSteps),
      '--events-file',
      run.eventsFile,
      '--approval-dir',
      run.approvalDir,
      '--run-id',
      run.id,
      '--ask-tool',
      approvalTools.join(','),
    ];
    /**
     * 每轮一个会话文件。
     *
     * 之前所有轮次共写 `<root>/.gamedream/session.json`，下一次执行直接覆盖——
     * "接着改一句话"在存储层等于"从头开始"，页面上的对话流只是最后一次运行的残影。
     * 文件按 run.id 命名（确定性），resume 时还找得回来。
     */
    const roundSession = sessionFileFor(this.root, run.id);
    try {
      mkdirSync(dirname(roundSession), { recursive: true });
      writeRoundMeta(this.root, {
        id: run.id,
        ...(batch.requestId ? { requestId: batch.requestId } : {}),
        prompt: batch.prompt,
        startedAt: run.startedAt,
        ...(run.outDir ? { outDir: run.outDir } : {}),
      });
    } catch {
      // 归档失败不能让执行跑不起来：最坏情况是这一轮不出现在对话历史里
    }
    args.push('--session-out', roundSession);
    if (mcpConfigs.length > 0) args.push('--mcp-config', mcpConfigs.join(','));
    /**
     * 素材库：只把目录传下去就够了，索引路径由 CLI 自己找（库根那份共享索引优先）。
     * 之前这里什么都不传，于是 Studio 里跑的 `list_art` 永远返回 "not configured"——
     * 画布上几十张图，agent 一张也看不到。
     */
    const artDir = this.env.GAMEDREAM_ART_DIR;
    if (artDir) args.push('--art-dir', artDir);
    if (maxTokens !== undefined) args.push('--max-tokens', String(maxTokens));
    if (maxPromptTokens !== undefined) args.push('--max-prompt-tokens', String(maxPromptTokens));
    if (maxCostUsd !== undefined) args.push('--max-cost', String(maxCostUsd));
    if (permissions) args.push('--permissions', permissions);
    if (eventSeqStart > 0) args.push('--event-seq-start', String(eventSeqStart));
    if (input.resume) args.push('--resume');
    args.push('--', batch.prompt);
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: this.root,
        env: { ...process.env, ...this.env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      run.status = 'failed';
      run.error = (error as Error).message;
      this.reconcile(batch);
      return;
    }
    this.children.set(run.id, child);
    run.pid = child.pid;
    this.persist(batch);
    const log: string[] = [];
    child.stdout?.on('data', (chunk) => {
      log.push(String(chunk));
      if (log.length > 80) log.shift();
      this.persistLog(run, log);
    });
    child.stderr?.on('data', (chunk) => {
      log.push(String(chunk));
      if (log.length > 80) log.shift();
      this.persistLog(run, log);
    });
    child.once('error', (error) => {
      run.status = 'failed';
      run.error = error.message;
      run.pid = undefined;
      this.children.delete(run.id);
      this.stopTimer(run.id);
      this.reconcile(batch);
    });
    child.once('close', (code) => {
      run.exitCode = code ?? undefined;
      run.pid = undefined;
      this.children.delete(run.id);
      this.readRun(batch, run);
      this.stopTimer(run.id);
      if (run.status === 'running' || run.status === 'awaiting-approval') {
        run.status = code === 0 ? 'finished' : 'failed';
        if (code !== 0 && !run.error) {
          run.error = `agent process exited with code ${code ?? 'unknown'}`;
        }
        run.finishedAt = new Date().toISOString();
      }
      this.reconcile(batch);
    });
    const timer = setInterval(() => this.readRun(batch, run), 300);
    this.timers.set(run.id, timer);
    this.readRun(batch, run);
  }

  /**
   * 把事件文件里新增的部分读进来，并顺手记下"这一轮写过哪些脚本"。
   *
   * 增量：只读新追加的字节。以前每 300ms 全量解析一次，几百步后就是每秒几 MB 的
   * 临时对象，4GB 堆顶不住（27 分钟 OOM 过一次）。
   */
  private pullEvents(run: AgentRun): AgentEvent[] {
    const cursor = this.eventCursors.get(run.id) ?? { offset: 0 };
    this.eventCursors.set(run.id, cursor);
    const fresh = readEventTail(run.eventsFile, cursor);
    if (fresh.length === 0) return fresh;
    run.events.push(...fresh);
    for (const event of fresh) this.noteScriptWrite(run, event);
    return fresh;
  }

  /**
   * 记一笔写入。
   *
   * `tool/start` 记"开始了"，`tool/end` 才敢记"写成功了"。两笔都要留：
   * 取消时进程是被 kill 的，最常见的情况正是"start 了、没 end"——那笔文件
   * 可能只写了一半，恰恰是取消之后最需要复查的东西。
   */
  private noteScriptWrite(run: AgentRun, event: AgentEvent): void {
    const tool = String(event.tool ?? '');
    if (!PATH_WRITE_TOOLS.has(tool)) return;
    if (event.type === 'tool/start') {
      const path = String((event.args as Record<string, unknown> | undefined)?.path ?? '');
      if (!path) return;
      const queue = this.writeQueue.get(run.id) ?? [];
      queue.push(path);
      this.writeQueue.set(run.id, queue);
      const pending = this.pendingWrites.get(run.id) ?? new Set<string>();
      pending.add(path);
      this.pendingWrites.set(run.id, pending);
      return;
    }
    if (event.type !== 'tool/end') return;
    const queued = this.writeQueue.get(run.id) ?? [];
    const path = queued.shift();
    if (path) this.pendingWrites.get(run.id)?.delete(path);
    if (!path || event.ok !== true || !path.endsWith('.gd')) return;
    const written = this.writtenScripts.get(run.id) ?? new Set<string>();
    written.add(path);
    this.writtenScripts.set(run.id, written);
  }

  /**
   * 取消之后复查"项目有没有被改坏"。
   *
   * 取消不是撤销：kill 掉进程时它可能正写到一个函数中间。以前界面只显示"已取消"，
   * 用户会以为只是没做完，接着在这个可能 parse 不过的项目上发下一句。
   * 这里用 agent 的同一套 check_script 判据，把结论写进界面。
   */
  private async inspectInterrupted(batch: AgentBatch, run: AgentRun): Promise<void> {
    const written = [...(this.writtenScripts.get(run.id) ?? [])];
    const pending = [...(this.pendingWrites.get(run.id) ?? [])];
    this.writtenScripts.delete(run.id);
    this.writeQueue.delete(run.id);
    this.pendingWrites.delete(run.id);
    const at = new Date().toISOString();
    const record = (status: AgentInterruptedCheck['status'], message: string): void => {
      run.interrupted = {
        at,
        status,
        checked: written,
        ...(pending.length > 0 ? { pendingWrites: pending } : {}),
        message,
      };
      run.events.push({
        seq: (run.events[run.events.length - 1]?.seq ?? 0) + 1,
        at,
        type: 'run/interrupted',
        status,
        message,
      });
      this.persist(batch);
      this.notify();
    };
    const halfWritten = pending.length > 0
      ? `有一笔写入没写完（${pending[0]} 等 ${pending.length} 个），文件可能只写了一半。`
      : '';
    // 只查最近改的几个：一个几十文件的轮次全查一遍要好几分钟，而取消后最先要
    // 确认的是"最后一笔有没有把项目弄坏"
    const targets = written.slice(-4);
    if (targets.length === 0) {
      record('none', `${halfWritten}这一轮还没写成功过脚本，但功能可能只做了一半。`);
      return;
    }
    if (!existsSync(join(run.outDir, 'project.godot'))) {
      record('unknown', `${halfWritten}这不是 Godot 工程，没有自动复查语法。`);
      return;
    }
    try {
      const godot = await detectGodot({ env: this.env });
      if (!godot) {
        record('unknown', `${halfWritten}没找到 Godot，没能复查语法；项目可能停在一半。`);
        return;
      }
      const broken: string[] = [];
      for (const path of targets) {
        const result = await checkScript(run.outDir, path, godot);
        if (!result.ok) {
          const first = result.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] ?? 'parse error';
          broken.push(`${path}: ${first.slice(0, 160)}`);
        }
      }
      if (broken.length > 0) {
        record('fail', `${halfWritten}被中断后语法检查没过：${broken.join(' / ')}`);
        return;
      }
      record('pass', `${halfWritten}改过的 ${targets.length} 个脚本仍能解析；但这一轮是被中断的，功能可能只做了一半。`);
    } catch (error) {
      record('unknown', `${halfWritten}复查没跑成：${(error as Error).message}`);
    }
  }

  private readRun(batch: AgentBatch, run: AgentRun): void {
    const fresh = this.pullEvents(run);
    if (fresh.length === 0) return;
    // 审批从新事件增量维护，避免每次把全部事件再扫一遍
    run.approvals = approvalsFromEvents(run.events);
    for (const event of fresh) {
      if (event.type === 'run/end') {
        run.report =
          typeof event.report === 'object' && event.report !== null
            ? (event.report as AgentReport)
            : undefined;
        run.score = scoreReport(run.report);
        if (run.report?.budgetExceeded) {
          run.status = 'budget-exceeded';
          const budget = run.report.budgetExceeded;
          run.error = budget.kind === 'cost'
            ? `cost budget exceeded: $${budget.used.toFixed(6)}/$${budget.limit.toFixed(6)}`
            : `token budget exceeded: ${budget.used}/${budget.limit}`;
        } else {
          run.status = run.report?.finished === false ? 'failed' : 'finished';
        }
        run.finishedAt = event.at;
        if (run.status === 'failed' && !run.error) {
          run.error = describeFailure(run.report, batch.maxSteps);
        }
      } else if (event.type === 'run/error') {
        run.status = 'failed';
        run.error = String(event.error ?? 'agent failed');
        run.finishedAt = event.at;
      } else if (event.type === 'run/canceled') {
        run.status = 'canceled';
        run.finishedAt = event.at;
      }
    }
    // 内存里只留最近一段：界面看的是"这轮在干什么"，历史去会话记录里翻
    const KEEP_EVENTS = 600;
    if (run.events.length > KEEP_EVENTS * 2) {
      run.events = run.events.slice(-KEEP_EVENTS);
    }
    // 正常收尾的轮次不需要留写入账本；canceled 要留着——复查还没跑
    if (run.status === 'finished' || run.status === 'failed' || run.status === 'budget-exceeded') {
      this.writtenScripts.delete(run.id);
      this.writeQueue.delete(run.id);
      this.pendingWrites.delete(run.id);
    }
    const pending = run.approvals.some((approval) => approval.status === 'pending');
    if (pending && run.status === 'running') run.status = 'awaiting-approval';
    else if (!pending && run.status === 'awaiting-approval') run.status = 'running';
    this.reconcile(batch);
  }

  private reconcile(batch: AgentBatch): void {
    batch.status = batchStatus(batch.candidates);
    const terminal = batch.status === 'finished'
      || batch.status === 'failed'
      || batch.status === 'budget-exceeded'
      || batch.status === 'canceled';
    // 只在"第一次"进入终态时通知：reconcile 会被反复调用
    const firstTime = terminal && !batch.finishedAt;
    if (terminal) {
      batch.finishedAt ??= new Date().toISOString();
      if (
        this.activeBatchId === batch.id
        && batch.candidates.every((run) => run.status !== 'running' && run.status !== 'awaiting-approval')
      ) {
        this.activeBatchId = undefined;
      }
    }
    this.persist(batch);
    this.notify();
    if (terminal && firstTime) {
      try {
        this.onBatchEnd?.(batch);
      } catch {
        // 通知失败不该影响批次本身的收尾
      }
    }
    if (terminal && this.activeBatchId === undefined) this.pumpQueue();
  }

  private pumpQueue(): void {
    if (!this.cliEntry) return;
    if (this.activeBatchId) {
      const active = this.batches.get(this.activeBatchId);
      if (
        active
        && (active.status === 'running'
          || active.status === 'awaiting-approval'
          || active.status === 'queued')
      ) {
        return;
      }
      this.activeBatchId = undefined;
    }
    while (this.queue.length > 0) {
      const id = this.queue.shift();
      if (!id) return;
      const batch = this.batches.get(id);
      if (!batch || batch.status !== 'queued' || batch.candidates.length === 0) continue;
      this.activeBatchId = id;
      batch.status = 'running';
      for (const run of batch.candidates) {
        run.status = 'running';
        run.startedAt = new Date().toISOString();
        run.error = undefined;
        run.finishedAt = undefined;
        this.spawn(batch, run, {
          prompt: batch.prompt,
          provider: batch.provider,
          skill: batch.skill,
          maxSteps: batch.maxSteps,
          maxTokens: batch.maxTokens,
          maxPromptTokens: batch.maxPromptTokens,
          maxCostUsd: batch.maxCostUsd,
          approvalTools: batch.approvalTools,
          resume: batch.resume,
        });
      }
      this.persist(batch);
      this.notify();
      return;
    }
  }

  private batchRoot(id: string): string {
    return join(this.root, '.gamedream', 'studio', 'agent', id);
  }

  private policyPath(): string {
    return join(this.root, '.gamedream', 'studio', 'agent-policy.json');
  }

  private persistLog(run: AgentRun, lines: string[]): void {
    run.log = lines.join('').slice(-12_000);
    try {
      writeFileSync(join(dirname(run.eventsFile), 'agent.log'), run.log, 'utf8');
    } catch {
      // Logging must not break the agent run.
    }
  }

  private persist(batch: AgentBatch): void {
    try {
      const file = join(this.batchRoot(batch.id), 'batch.json');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify(
          {
            ...batch,
            candidates: batch.candidates.map((run) => ({
              ...run,
              events: undefined,
            })),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    } catch {
      // Persistence is best effort; the live process remains usable.
    }
  }

  private loadBatches(): void {
    const root = join(this.root, '.gamedream', 'studio', 'agent');
    if (!existsSync(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(root, entry.name, 'batch.json');
      if (!existsSync(file)) continue;
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as AgentBatch;
        if (!raw?.id || !Array.isArray(raw.candidates)) continue;
        for (const run of raw.candidates) {
          run.events = readEvents(run.eventsFile);
          run.approvals = approvalsFromEvents(run.events);
          if (run.status === 'running' || run.status === 'awaiting-approval') {
            // studio 崩过/重启过之后，batch.json 里还写着 running，但子进程早没了。
            // 不校验就会永远显示"进行中"，人也等不到结果。
            const alive = run.pid !== undefined && isProcessAlive(run.pid);
            if (alive) {
              run.status = 'running';
              run.error = undefined;
              run.finishedAt = undefined;
            } else {
              run.status = 'failed';
              run.pid = undefined;
              run.error = run.error ?? 'studio 重启过，这一轮已中断（会话记录还在，可以重跑）';
              run.finishedAt = run.finishedAt ?? new Date().toISOString();
            }
          }
          run.score = run.score ?? scoreReport(run.report);
        }
        raw.status = batchStatus(raw.candidates);
        this.batches.set(raw.id, raw);
        if (this.reapStaleBatch(raw)) this.persist(raw);
      } catch {
        // Ignore malformed history entries.
      }
    }
  }

  private reapStaleBatch(batch: AgentBatch): boolean {
    let changed = false;
    for (const run of batch.candidates) {
      if (!Number.isInteger(run.pid) || (run.pid as number) <= 0) continue;
      const pid = run.pid as number;
      let killed = false;
      let verified = false;
      if (processAlive(pid)) {
        const command = processCommandLine(pid);
        verified = Boolean(command && command.includes(run.id));
        if (verified) {
          killPidTree(pid);
          killed = true;
        }
      }
      const events = readEvents(run.eventsFile);
      const seq = events.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
      appendFileSync(
        run.eventsFile,
        `${JSON.stringify({
          seq,
          at: new Date().toISOString(),
          runId: run.id,
          type: 'run/reaped',
          pid,
          killed,
          verified,
        })}\n`,
        'utf8',
      );
      run.pid = undefined;
      run.events = readEvents(run.eventsFile);
      if (killed) run.error = 'stale agent process reaped on restart';
      changed = true;
    }
    return changed;
  }

  private recoverInterrupted(): void {
    if (!this.cliEntry) return;
    for (const batch of this.batches.values()) {
      const interrupted = batch.candidates.filter(
        (run) => run.status === 'running' || run.status === 'awaiting-approval',
      );
      if (interrupted.length === 0) continue;
      this.activeBatchId = batch.id;
      batch.status = 'running';
      batch.finishedAt = undefined;
      for (const run of interrupted) {
        const events = readEvents(run.eventsFile);
        let maxSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);
        const pending = approvalsFromEvents(events).filter(
          (approval) => approval.status === 'pending',
        );
        for (const approval of pending) {
          maxSeq += 1;
          appendFileSync(
            run.eventsFile,
            `${JSON.stringify({
              seq: maxSeq,
              at: new Date().toISOString(),
              runId: run.id,
              type: 'approval/decision',
              id: approval.id,
              tool: approval.tool,
              allowed: false,
              reason: 'agent interrupted; approval expired',
            })}\n`,
            'utf8',
          );
        }
        run.events = readEvents(run.eventsFile);
        run.approvals = approvalsFromEvents(run.events);
        run.status = 'running';
        run.error = undefined;
        run.finishedAt = undefined;
        this.spawn(
          batch,
          run,
          {
            prompt: batch.prompt,
            provider: batch.provider,
            skill: batch.skill,
            maxSteps: batch.maxSteps,
            maxTokens: batch.maxTokens,
            maxPromptTokens: batch.maxPromptTokens,
            maxCostUsd: batch.maxCostUsd,
            approvalTools: batch.approvalTools,
            resume: true,
          },
          maxSeq + 1,
        );
      }
      this.persist(batch);
      this.notify();
    }
    const queued = [...this.batches.values()]
      .filter((batch) => batch.status === 'queued')
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    for (const batch of queued) {
      if (!this.queue.includes(batch.id)) this.queue.push(batch.id);
    }
    this.pumpQueue();
  }

  private stopTimer(runId: string): void {
    const timer = this.timers.get(runId);
    if (timer) clearInterval(timer);
    this.timers.delete(runId);
  }

  private kill(child: ChildProcess): void {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  }
}
