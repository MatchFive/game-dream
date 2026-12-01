import { describe, expect, it } from 'vitest';
import { decideFinish } from '../src/commands/develop.js';

/**
 * 交付闸的口径。
 *
 * 现场：12 轮里 8 轮 G1–G3 全过，`finish` 却只被调了 3 次——因为计划没勾完就
 * 一直拦着，模型只好继续磨步数（收工率 2/12）。计划是排序工具，不是交付门槛。
 */
describe('finish decision', () => {
  const base = { verified: true, mutated: true, planItems: 3, openItems: [] as string[] };

  it('allows finishing when gates pass, files changed, and the plan is complete', () => {
    expect(decideFinish(base)).toEqual({ ok: true });
  });

  it('still allows finishing when plan items are open, but reports them', () => {
    const decision = decideFinish({ ...base, openItems: ['接出生点', '关色罩', '跑标记'] });
    expect(decision.ok).toBe(true);
    // 提示要能进 finish 的输出，让人和模型都知道"没全勾完"
    expect(decision.openPlan).toEqual({ count: 3, titles: ['接出生点', '关色罩', '跑标记'] });
  });

  it('rejects an empty plan: that is "not planned yet", not "done"', () => {
    const decision = decideFinish({ ...base, planItems: 0 });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toContain('todo_write');
  });

  it('rejects when nothing was changed, even if gates pass', () => {
    const decision = decideFinish({ ...base, mutated: false });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toContain('no file has been changed');
  });

  it('rejects before verification passes', () => {
    const decision = decideFinish({ ...base, verified: false, openItems: ['x'] });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toContain('verification');
  });
});
