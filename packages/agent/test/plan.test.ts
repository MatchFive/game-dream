import { describe, expect, it } from 'vitest';
import { createPlanPlugin, renderPlan } from '../src/harness/plan.js';
import { AgentSession } from '../src/harness/session.js';

describe('plan plugin', () => {
  it('keeps exactly one active item and renders progress', async () => {
    const saved: unknown[] = [];
    const plan = createPlanPlugin<Record<string, never>>({ save: (items) => saved.push(items) });
    const tool = plan.plugin.tools?.[0];
    expect(tool?.name).toBe('todo_write');

    const result = await tool!.execute(
      {
        items: [
          { title: 'realm variable + HUD', status: 'active' },
          { title: 'tribulation timer', status: 'active' },
          { title: 'breakthrough buffs', status: 'pending' },
        ],
      },
      {},
    );

    expect(result.ok).toBe(true);
    // 同时给两个 active 时只保留第一个，其余退回 pending
    expect(plan.items().map((item) => item.status)).toEqual(['active', 'pending', 'pending']);
    expect(result.output).toContain('Next: realm variable + HUD');
    expect(saved).toHaveLength(1);
    expect(plan.isComplete()).toBe(false);
  });

  it('treats a plan with no active item as starting the first pending one', async () => {
    const plan = createPlanPlugin<Record<string, never>>();
    await plan.plugin.tools![0].execute(
      { items: [{ title: 'a' }, { title: 'b' }] },
      {},
    );
    expect(plan.items()[0]?.status).toBe('active');
  });

  it('is only complete when every item is done', async () => {
    const plan = createPlanPlugin<Record<string, never>>();
    const tool = plan.plugin.tools![0];
    await tool.execute({ items: [{ title: 'a', status: 'done' }, { title: 'b' }] }, {});
    expect(plan.isComplete()).toBe(false);
    expect(plan.remaining()).toHaveLength(1);
    await tool.execute(
      { items: [{ title: 'a', status: 'done' }, { title: 'b', status: 'done' }] },
      {},
    );
    expect(plan.isComplete()).toBe(true);
    expect(plan.remaining()).toHaveLength(0);
  });

  it('nudges once when the model starts editing without a plan', async () => {
    const plan = createPlanPlugin<Record<string, never>>({ nudgeAfterSteps: 2 });
    const session = new AgentSession();
    session.appendUser('build a town');
    await plan.plugin.onStepStart?.({ session, step: 1, context: {} });
    expect(session.messages.filter((m) => (m.content ?? '').includes('todo_write with 3-8'))).toHaveLength(0);
    await plan.plugin.onStepStart?.({ session, step: 2, context: {} });
    await plan.plugin.onStepStart?.({ session, step: 3, context: {} });
    const nudges = session.messages.filter((m) => (m.content ?? '').includes('todo_write with 3-8'));
    expect(nudges).toHaveLength(1);
  });

  it('resumes a stored plan and rejects empty writes', async () => {
    const plan = createPlanPlugin<Record<string, never>>({
      load: () => [{ title: 'left over', status: 'active' }],
    });
    expect(plan.items()).toHaveLength(1);
    const result = await plan.plugin.tools![0].execute({ items: [] }, {});
    expect(result.ok).toBe(false);
    expect(plan.render()).toContain('left over');
  });

  it('renders an empty plan without crashing', () => {
    expect(renderPlan([])).toBe('plan: (empty)');
  });
});
