import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_STEPS as cliFuse } from '../src/commands/develop.js';
import { DEFAULT_MAX_STEPS as studioDefault } from '@gamedream/studio';

/**
 * 步数熔断只能有一个值。
 *
 * 事故：CLI 的 `develop` 早就从 24 放宽到 400（判环交给 LoopGuard），
 * 但 Studio 的 `AgentManager` 还留着自己那份 24，并且又 `Math.min(64, …)`
 * 压了一次。于是同一条任务在 CLI 里能跑完，在 Studio 里 24 步就被判
 * "步数用尽 · 未完成"——用户以为"解禁了怎么还停"。
 *
 * 两处常量不在一层（studio 不能反过来 import cli，会成环），所以用断言钉住。
 */
describe('step fuse', () => {
  it('uses the same budget in the CLI and in Studio', () => {
    expect(studioDefault).toBe(cliFuse);
  });

  it('is a fuse, not a business limit', () => {
    // 24 那套"读→改→验→修一次"的经验值早就证明不够；低于 100 就是在限制干活
    expect(cliFuse).toBeGreaterThanOrEqual(100);
  });
});
