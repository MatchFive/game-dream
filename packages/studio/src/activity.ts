import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 项目"实现情况"的只读快照。
 *
 * 为什么需要它：agent 的产出是代码（`modules/**`）和运行痕迹（`.gamedream/*.jsonl`），
 * 而 Studio 原来的首页只认"场景"，一个用 `dream request run` 做出来的 Godot 工程
 * 在工作台里是一片空白 —— 看得见工程，看不见它做到哪了。
 */

export interface ActivityPlanItem {
  title: string;
  status: string;
}

export interface ActivityTool {
  tool: string;
  ok: boolean;
  at?: string;
}

export interface ActivityRun {
  steps: number;
  finished?: boolean;
  /** 每一步之间的停顿；用来判断它是在跑还是卡住了 */
  lastEventAt?: string;
  tools: Array<{ tool: string; count: number }>;
  failures: string[];
  recent: ActivityTool[];
}

export interface ProjectActivity {
  plan: ActivityPlanItem[];
  planUpdatedAt?: string;
  run?: ActivityRun;
  /** 源码里出现的验收标记（GAMEDREAM_*），就是"功能有没有真的落地"的证据 */
  markers: string[];
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function readPlan(root: string): { plan: ActivityPlanItem[]; planUpdatedAt?: string } {
  const raw = readJson<{ items?: ActivityPlanItem[]; updatedAt?: string }>(
    join(root, '.gamedream', 'plan.json'),
  );
  const plan = (raw?.items ?? [])
    .filter((item) => item && typeof item.title === 'string')
    .map((item) => ({ title: item.title, status: String(item.status ?? 'pending') }));
  return { plan, planUpdatedAt: raw?.updatedAt };
}

interface SessionEvent {
  type?: string;
  tool?: string;
  ok?: boolean;
  finished?: boolean;
  step?: number;
  content?: string;
}

/** 读最近一轮（最后一个 turn/start 之后）的执行痕迹。 */
export function readLastRun(root: string): ActivityRun | undefined {
  const file = join(root, '.gamedream', 'session.jsonl');
  if (!existsSync(file)) return undefined;
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return undefined;
  }
  const events: SessionEvent[] = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as SessionEvent);
    } catch {
      // 半行/坏行跳过：这是日志，不是数据库
    }
  }
  if (events.length === 0) return undefined;
  let start = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') {
      start = index;
      break;
    }
  }
  const turn = events.slice(start);
  const counts = new Map<string, number>();
  const recent: ActivityTool[] = [];
  const failures: string[] = [];
  let steps = 0;
  let finished: boolean | undefined;
  for (const event of turn) {
    if (event.type === 'step/end') steps += 1;
    if (event.type === 'turn/end') finished = event.finished === true;
    if (event.type !== 'tool/result') continue;
    const tool = String(event.tool ?? 'tool');
    counts.set(tool, (counts.get(tool) ?? 0) + 1);
    recent.push({ tool, ok: event.ok !== false });
    if (event.ok === false && !failures.includes(tool)) failures.push(tool);
  }
  let lastEventAt: string | undefined;
  try {
    lastEventAt = statSync(file).mtime.toISOString();
  } catch {
    lastEventAt = undefined;
  }
  return {
    steps,
    finished,
    lastEventAt,
    tools: [...counts.entries()]
      .map(([tool, count]) => ({ tool, count }))
      .sort((left, right) => right.count - left.count)
      .slice(0, 8),
    failures,
    recent: recent.slice(-8).reverse(),
  };
}

const MARKER = /\bGAMEDREAM_[A-Z0-9_]{2,}\b/g;

function collectMarkers(dir: string, found: Set<string>, budget: { files: number }): void {
  if (budget.files <= 0 || !existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (budget.files <= 0) return;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkers(full, found, budget);
      continue;
    }
    if (!entry.name.endsWith('.gd') && !entry.name.endsWith('.tscn')) continue;
    budget.files -= 1;
    let text: string;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const match of text.match(MARKER) ?? []) found.add(match);
  }
}

/**
 * 扫 `modules/` 与 `game/` 里的验收标记。
 *
 * 这是"功能是否真的落地"最直接的证据：代码写了但没打印标记，说明它没跑到那条路径。
 * 只读 .gd/.tscn，且有文件数上限，别把一个 1.7G 的工程拖死。
 */
export function scanMarkers(root: string): string[] {
  const found = new Set<string>();
  const budget = { files: 400 };
  for (const dir of ['modules', 'game']) {
    collectMarkers(join(root, dir), found, budget);
  }
  return [...found].sort();
}

export function readActivity(root: string): ProjectActivity {
  const { plan, planUpdatedAt } = readPlan(root);
  return {
    plan,
    planUpdatedAt,
    run: readLastRun(root),
    markers: scanMarkers(root),
  };
}

/**
 * 一轮对话里发生了什么，按发生顺序摊平。
 *
 * 从 `session.jsonl` 读。原来前端只显示"工具 ×N / 失败工具"这种统计，
 * 看不出它到底读了什么、改了什么、卡在哪一步——统计能说明"跑了 24 步"，
 * 说明不了"24 步全在读同一个文件"。
 */
export interface SessionEntry {
  kind: 'user' | 'assistant' | 'tool' | 'notice';
  /** 工具名或提示类型 */
  tool?: string;
  ok?: boolean;
  /** 参数摘要，一行 */
  detail?: string;
  /** 正文/输出，已截断 */
  text?: string;
  /**
   * 写操作改了这里多少行（从工具结果文本里解析）。
   *
   * 工具结果是唯一能带出去的通道：整份 diff 进上下文会把模型撑爆，
   * 所以 write_file/edit_file 只报"增删几行"，前端拿它显示 `+18 −4`。
   */
  added?: number;
  removed?: number;
}

export interface SessionTurn {
  steps: number;
  finished: boolean;
  /** finished / max-steps / budget / stopped —— 没做完时前端要说明原因 */
  reason?: string;
}

/** finish 工具里 agent 自己写的收工说明 */
export interface SessionAcceptance {
  item: string;
  evidence?: string;
}

export interface SessionFinish {
  /** 一段话总结这一轮做了什么 */
  summary?: string;
  /** 逐条对应需求的验收项 + 证据 */
  acceptance?: SessionAcceptance[];
}

export interface SessionChange {
  path: string;
  added: number;
  removed: number;
}

export interface SessionTranscript {
  entries: SessionEntry[];
  /**
   * 这一轮**全部**写操作按文件汇总。
   *
   * entries 只回最近 N 条（一轮可能上千条，全塞给页面就是 20MB），
   * 于是"本轮总结"曾经只统计到尾巴：一条实改了 8 个文件的轮次，
   * 界面上写着"改动 1 个文件"。这里在解析时顺手把整份文件扫完，
   * 截断只影响流水，不影响统计。
   */
  changes?: SessionChange[];
  /** entries 被截断过：界面要说明"下面只是最近的一段" */
  truncated?: boolean;
  turn?: SessionTurn;
  /**
   * 这一轮的收工总结（来自 `finish` 工具的参数）。
   *
   * 以前它只作为工具调用参数躺在会话里，界面上只看到 "finish" 三个字——
   * 而模型其实写了一段总结和逐条验收证据，这是"本轮做了什么"最该露出来的东西。
   */
  finish?: SessionFinish;
}

/**
 * 从写操作的输出里认出行级增删。
 *
 * 认三种形态（CLI 的 `formatLineStats` 产出）：
 *   `(new file, +120 lines)` / `(+18 −4 lines)` / `(~+18 ~−4 lines)`
 * 减号既有 U+2212 也有 ASCII，两种都认——不然 Windows 上会漏。
 */
function parseLineStats(text: string): { added: number; removed: number } | undefined {
  const created = text.match(/\(new file, \+(\d+) lines?\)/);
  if (created) return { added: Number(created[1]), removed: 0 };
  const changed = text.match(/\((?:~?\+(\d+) ~?−(\d+)|~?\+(\d+) -(\d+)) lines?\)/);
  if (changed) {
    const added = Number(changed[1] ?? changed[3]);
    const removed = Number(changed[2] ?? changed[4]);
    if (Number.isFinite(added) && Number.isFinite(removed)) return { added, removed };
  }
  return undefined;
}

/**
 * 解析 finish 的参数：`{summary, acceptance:[{item, evidence}]}`。
 *
 * 模型偶尔会把它写成非 JSON（被截断之类），这时宁可没有总结，也不要抛错——
 * 会话记录本身比总结更重要。
 */
function parseFinishArguments(raw: string): SessionFinish | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
    const acceptance = Array.isArray(parsed.acceptance)
      ? parsed.acceptance
        .map((entry) => {
          const item = typeof entry === 'object' && entry !== null
            ? String((entry as Record<string, unknown>).item ?? '')
            : '';
          const evidence = typeof entry === 'object' && entry !== null
            ? (entry as Record<string, unknown>).evidence
            : undefined;
          return {
            item: item.trim(),
            ...(typeof evidence === 'string' && evidence.trim() ? { evidence: evidence.trim() } : {}),
          };
        })
        .filter((entry) => entry.item)
      : [];
    if (!summary && acceptance.length === 0) return undefined;
    return { ...(summary ? { summary } : {}), ...(acceptance.length ? { acceptance } : {}) };
  } catch {
    return undefined;
  }
}

/** 参数只留一行：read_file 的路径、patch 的目标，比整个 JSON 好读 */
function summarizeArguments(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pick = ['path', 'file', 'target', 'query', 'pattern', 'skill', 'name', 'title']
      .map((key) => parsed[key])
      .find((value) => typeof value === 'string' && value);
    if (typeof pick === 'string') return pick;
    const keys = Object.keys(parsed);
    if (keys.length === 0) return '';
    return keys.slice(0, 3).join(', ');
  } catch {
    return raw.slice(0, 60);
  }
}

/** 读某一轮的会话文件（Studio 每轮一份，见 sessions.ts） */
/**
 * 会话记录的解析缓存：同一个文件（大小 + mtime 没变）不重复解析。
 *
 * 跑一轮的时候页面每 1.5 秒拉一次，而单轮记录可能有一两 MB——每次全量 parse
 * 既费 CPU 也产生一堆临时对象，跟"事件列表爆内存"是同一类问题。
 */
const transcriptCache = new Map<string, { key: string; value: SessionTranscript; limit: number }>();

export function readSessionFile(file: string, limit = 200): SessionTranscript {
  if (!existsSync(file)) return { entries: [] };
  try {
    const info = statSync(file);
    const key = `${info.size}:${info.mtimeMs}:${limit}`;
    const hit = transcriptCache.get(file);
    if (hit && hit.key === key) return hit.value;
    const value = readSessionFileUncached(file, limit);
    transcriptCache.set(file, { key, value, limit });
    // 缓存不设上限也没关系（一轮一个文件），但换个工程时别无限长
    if (transcriptCache.size > 64) {
      const oldest = transcriptCache.keys().next().value;
      if (oldest) transcriptCache.delete(oldest);
    }
    return value;
  } catch {
    return readSessionFileUncached(file, limit);
  }
}

function readSessionFileUncached(file: string, limit = 200): SessionTranscript {
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return { entries: [] };
  }
  const events: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // 日志写到一半的行，跳过
    }
  }

  const entries: SessionEntry[] = [];
  let turn: SessionTurn | undefined;
  let finish: SessionFinish | undefined;
  /** 已经发出、还没等到结果的工具调用（同一个工具可能连着调多次，按顺序配对） */
  const pending: number[] = [];

  for (const event of events) {
    const type = String(event.type ?? '');
    if (type === 'user/message') {
      const text = String(event.content ?? '');
      // 压缩历史是内部动作，不是用户说的话
      if (text.startsWith('[Earlier tool history compacted')) continue;
      entries.push({ kind: 'user', text });
      continue;
    }
    if (type === 'system/nudge') {
      // 框架的提醒：不是用户说的，也不该混在工具里——单独一行说明"系统在纠正 agent"
      const text = String(event.content ?? '').replace(/\s+/g, ' ').trim();
      entries.push({ kind: 'notice', text: `系统提示 · ${text.slice(0, 160)}` });
      continue;
    }
    if (type === 'assistant/tool_calls') {
      const content = String(event.content ?? '').trim();
      if (content) entries.push({ kind: 'assistant', text: content });
      const calls = Array.isArray(event.calls) ? (event.calls as Array<Record<string, unknown>>) : [];
      for (const call of calls) {
        // finish 的参数就是这一轮的总结，单独留下来给"本轮总结"用
        if (String(call.name ?? '') === 'finish') {
          const parsed = parseFinishArguments(String(call.arguments ?? ''));
          if (parsed) finish = parsed;
        }
        entries.push({
          kind: 'tool',
          tool: String(call.name ?? 'tool'),
          detail: summarizeArguments(String(call.arguments ?? '')),
        });
        pending.push(entries.length - 1);
      }
      continue;
    }
    if (type === 'tool/result') {
      const index = pending.shift();
      const entry = index !== undefined ? entries[index] : undefined;
      if (entry) {
        entry.ok = event.ok !== false;
        const content = String(event.content ?? '');
        entry.text = content.slice(0, 1500);
        const stats = parseLineStats(content);
        if (stats) {
          entry.added = stats.added;
          entry.removed = stats.removed;
        }
      }
      continue;
    }
    if (type === 'guard/fire') {
      // 被守卫拦下：这是"它为什么停/为什么换动作"的直接解释，必须给用户看见
      const kind = String(event.kind ?? '');
      const tool = String(event.tool ?? '');
      const label = kind === 'dup-call'
        ? `拦截 · ${tool} 与第 ${Number(event.refStep ?? 0)} 步参数相同，已返回上次结果`
        : kind === 'dup-reject'
          ? `拒绝 · ${tool} 同参数重复太多次，已直接判错`
          : kind === 'cycle'
            ? `拦截 · 检测到循环（${tool}）`
            : `提醒 · 连续多步没有新信息（${tool}）`;
      entries.push({ kind: 'notice', text: label });
      continue;
    }
    if (type === 'session/compact') {
      entries.push({ kind: 'notice', text: '上下文过长，历史已压缩（后面的步骤看不到前面的细节）' });
      continue;
    }
    if (type === 'turn/start') {
      entries.push({ kind: 'notice', text: `开始执行 · 第 ${Number(event.step ?? 0) + 1} 轮` });
      continue;
    }
    if (type === 'turn/end') {
      turn = {
        steps: Number(event.steps ?? 0),
        finished: event.finished === true,
        ...(typeof event.reason === 'string' ? { reason: event.reason } : {}),
      };
      continue;
    }
  }

  // 统计只认写操作：路径来自调用参数，行数来自结果里的 (+a −b)
  const changed = new Map<string, SessionChange>();
  for (const entry of entries) {
    if (entry.kind !== 'tool' || !entry.detail || !entry.ok) continue;
    if (entry.tool !== 'write_file' && entry.tool !== 'edit_file') continue;
    if (entry.added === undefined && entry.removed === undefined) continue;
    const current = changed.get(entry.detail) ?? { path: entry.detail, added: 0, removed: 0 };
    current.added += entry.added ?? 0;
    current.removed += entry.removed ?? 0;
    changed.set(entry.detail, current);
  }

  return {
    entries: entries.slice(-limit),
    ...(changed.size > 0
      ? { changes: [...changed.values()].sort((left, right) => right.added + right.removed - (left.added + left.removed)) }
      : {}),
    ...(entries.length > limit ? { truncated: true } : {}),
    ...(turn ? { turn } : {}),
    ...(finish ? { finish } : {}),
  };
}

/** 老路径：`<root>/.gamedream/session.jsonl`（没有按轮分文件时的兜底） */
export function readSessionTranscript(root: string, limit = 200): SessionTranscript {
  return readSessionFile(join(root, '.gamedream', 'session.jsonl'), limit);
}
