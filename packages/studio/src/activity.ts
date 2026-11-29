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
