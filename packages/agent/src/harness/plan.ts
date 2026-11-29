import type { HarnessTool } from './loop.js';
import type { HarnessPlugin } from './plugins.js';

export type PlanStatus = 'pending' | 'active' | 'done';

export interface PlanItem {
  title: string;
  status: PlanStatus;
}

export interface PlanPluginOptions {
  /** 上一次运行留下的计划（续跑用）。读不到就返回 undefined。 */
  load?: () => PlanItem[] | undefined;
  /** 计划变化时落盘，让下一次运行能接着做。 */
  save?: (items: PlanItem[]) => void;
  /** 跑到第几步还没有计划就提醒一次。默认 3。 */
  nudgeAfterSteps?: number;
  /** 哪些工具算"改代码"（用来判断某个 active 步是不是已经做完了） */
  mutatingTools?: string[];
}

export interface PlanController<TContext> {
  plugin: HarnessPlugin<TContext>;
  items: () => PlanItem[];
  remaining: () => PlanItem[];
  isComplete: () => boolean;
  render: () => string;
}

const DONE_NUDGE =
  'Every plan step is marked done. If verify passes and the acceptance items are met, call finish now. '
  + 'If something is still missing, add it as a new step in todo_write and continue.';

const PROGRESS_NUDGE =
  'You have landed several edits on this step. If it is actually implemented, mark it done in todo_write '
  + 'and set the next step active before continuing; do not leave a finished step hanging as active.';

const PLAN_NUDGE =
  'You have not written a plan yet. Before touching any file, call todo_write with 3-8 concrete steps '
  + '(one subsystem each, small enough to finish in a few edits), keeping exactly one item active. '
  + 'Then execute them in order and update the list as each one lands.';

function asStatus(value: unknown): PlanStatus {
  return value === 'done' || value === 'active' ? value : 'pending';
}

/**
 * 计划列表的归一化：只保留有标题的项、状态只认三种、最多一个 active。
 * 模型给的计划常常是「全 pending」或「几个 active」，直接按它显示会让人看不清现在做到哪。
 */
function normalize(items: PlanItem[]): PlanItem[] {
  const cleaned = items
    .map((item) => ({ title: String(item?.title ?? '').trim(), status: asStatus(item?.status) }))
    .filter((item) => item.title.length > 0)
    .slice(0, 24);
  let activeSeen = false;
  for (const item of cleaned) {
    if (item.status !== 'active') continue;
    if (activeSeen) item.status = 'pending';
    activeSeen = true;
  }
  if (!activeSeen && cleaned.some((item) => item.status === 'pending')) {
    const next = cleaned.find((item) => item.status === 'pending');
    if (next) next.status = 'active';
  }
  return cleaned;
}

export function renderPlan(items: PlanItem[]): string {
  if (items.length === 0) return 'plan: (empty)';
  const mark = (status: PlanStatus): string =>
    status === 'done' ? '[x]' : status === 'active' ? '[>]' : '[ ]';
  const done = items.filter((item) => item.status === 'done').length;
  const body = items
    .map((item, index) => `${index + 1}. ${mark(item.status)} ${item.title}`)
    .join('\n');
  return `${body}\n(${done}/${items.length} done)`;
}

/**
 * 一个最小的 plan-execute 机制：模型先把要做的事写成待办清单，再逐条执行。
 *
 * 为什么需要它：一口气做完「计时器 + Boss + 境界 + HUD」这种需求时，模型会在一次回复里
 * 想完整套实现，输出预算烧在思考上、正文为空。拆成清单后每一步都小到能落笔，
 * 而且清单会落盘，跑到一半超时也能从剩下的项接着做。
 */
export function createPlanPlugin<TContext>(
  options: PlanPluginOptions = {},
): PlanController<TContext> {
  let items: PlanItem[] = normalize(options.load?.() ?? []);
  let nudged = false;
  const nudgeAfterSteps = options.nudgeAfterSteps ?? 3;
  const mutating = new Set(options.mutatingTools ?? ['write_file', 'edit_file', 'patch', 'compose']);
  // 当前 active 步已经改了几次文件；勾掉或换步就清零
  let editsOnActive = 0;
  let nudgedForActive = '';
  let completedNudged = false;

  const tool: HarnessTool<TContext> = {
    name: 'todo_write',
    description:
      'Record or update the task plan: {"items":[{"title","status"}]}. status is pending|active|done. '
      + 'Call it once before editing (3-8 steps, one subsystem each), then after each step that lands. '
      + 'The list is persisted, so a later run can continue from it.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'active', 'done'] },
            },
            required: ['title'],
          },
        },
      },
      required: ['items'],
    },
    async execute(args) {
      const raw = args.items;
      if (!Array.isArray(raw)) {
        return { ok: false, output: 'items is required: an array of {title, status}' };
      }
      const next = normalize(raw as PlanItem[]);
      if (next.length === 0) {
        // 空写入不覆盖旧计划：模型偶尔会先发一次空数组探路
        return { ok: false, output: 'plan is empty: give at least one titled step' };
      }
      const changedActive =
        items.find((item) => item.status === 'active')?.title
        !== next.find((item) => item.status === 'active')?.title;
      items = next;
      if (changedActive) editsOnActive = 0;
      options.save?.(items);
      const active = items.find((item) => item.status === 'active');
      // 清单全勾上却没人喊收工，是实测里最常见的一次空转（整轮 finish=false）。
      // 收工提醒放在 onToolResult：那里才有 session 可以插话。
      const nowComplete = items.every((item) => item.status === 'done');
      return {
        ok: true,
        output: `${renderPlan(items)}${active ? `\nNext: ${active.title}` : ''}${
          nowComplete ? '\nAll steps done - verify, then finish.' : ''
        }`,
      };
    },
  };

  const plugin: HarnessPlugin<TContext> = {
    name: 'plan',
    tools: [tool],
    onStepStart({ session, step }) {
      if (nudged || items.length > 0 || step < nudgeAfterSteps) return;
      nudged = true;
      session.appendUser(PLAN_NUDGE);
    },
    onToolResult({ session, tool }) {
      // 工具结果回填之后，如果清单刚好全勾上，催一次收工
      if (tool === 'todo_write' && items.length > 0 && items.every((item) => item.status === 'done')) {
        editsOnActive = 0;
        nudgedForActive = '';
        if (!completedNudged) {
          completedNudged = true;
          session.appendUser(DONE_NUDGE);
        }
        return;
      }
      if (tool === 'todo_write') {
        editsOnActive = 0;
        nudgedForActive = '';
        return;
      }
      if (!mutating.has(tool)) return;
      editsOnActive += 1;
      const active = items.find((item) => item.status === 'active');
      if (editsOnActive < 5 || !active || nudgedForActive === active.title) return;
      nudgedForActive = active.title;
      session.appendUser(PROGRESS_NUDGE);
    },
  };

  return {
    plugin,
    items: () => items,
    remaining: () => items.filter((item) => item.status !== 'done'),
    isComplete: () => items.length > 0 && items.every((item) => item.status === 'done'),
    render: () => renderPlan(items),
  };
}
