import { describe, expect, it } from 'vitest';
import { boundaryHint, looksLikeRefactor } from './refactor-hint';

/**
 * 重构类需求的识别。
 *
 * 这条提示存在的依据：同一个项目、同一个模型，跨 1800 行搬 8 个函数跑了 43 步 0 写入
 * 就停了；拆成「一次一个函数 + 写明依赖边界」之后三轮都 finished。
 * 需求写法比机制更能决定成败。
 */
describe('looksLikeRefactor', () => {
  it('catches the phrasings that actually appeared in this project', () => {
    for (const text of [
      '把 HUD 从 survivor.gd 里拆成独立脚本',
      '把 HUD 底板构建拆出去',
      '把连杀逻辑抽出成 kill_streak.gd',
      '重构 _update_hud',
      '提取渲染相关代码',
      '把灵脉相关整体迁出去',
      '搬到新脚本里',
      'refactor the loader',
      'extract the HUD panel code',
      'split this file',
    ]) {
      expect(looksLikeRefactor(text), text).toBe(true);
    }
  });

  it('stays quiet for feature work and fixes', () => {
    for (const text of [
      '加一个连杀奖励：3/5/10 连杀回血',
      '修一个语法错误，让项目重新能加载',
      'HUD 上显示当前场景名',
      '把血条颜色改深一点',
      '让敌人在第 30 秒变强',
    ]) {
      expect(looksLikeRefactor(text), text).toBe(false);
    }
  });
});

describe('boundaryHint', () => {
  it('covers the four things that made the difference', () => {
    const hint = boundaryHint();
    // 一次一个单元
    expect(hint).toContain('只动');
    // 依赖边界
    expect(hint).toContain('依赖边界');
    // 纯搬运不改数值
    expect(hint).toContain('逐字照搬');
    // 搬不动要说清楚，别交半成品
    expect(hint).toContain('不要交一个半成品');
  });

  it('leaves the specifics to the author instead of guessing', () => {
    // 每个重构的依赖边界都不同，写死会误导
    expect(boundaryHint()).toContain('<');
  });
});
