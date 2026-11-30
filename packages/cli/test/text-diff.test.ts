import { describe, expect, it } from 'vitest';
import { formatLineStats, lineStats } from '../src/commands/text-diff.js';

/**
 * "+18 −4" 这类数字必须是真的。
 *
 * 之前工具只回 "wrote 3200 bytes"：是新建空文件，还是把 400 行的表重写成 600 行，
 * 从会话里完全看不出来。这里算的是行级增删（LCS），不是字节数换算。
 */
describe('line stats', () => {
  it('reports a new file as pure additions', () => {
    const stats = lineStats(undefined, 'a\nb\nc');
    expect(stats).toMatchObject({ added: 3, removed: 0, created: true });
    expect(formatLineStats(stats)).toBe(' (new file, +3 lines)');
  });

  it('counts an append as additions only', () => {
    const stats = lineStats('a\nb', 'a\nb\nc\nd');
    expect(stats).toMatchObject({ added: 2, removed: 0 });
    expect(formatLineStats(stats)).toBe(' (+2 −0 lines)');
  });

  it('counts a middle edit exactly', () => {
    // 中间两行换掉，头尾不变
    const before = ['func a():', '  pass', 'func b():', '  pass', 'func c():', '  pass'].join('\n');
    const after = ['func a():', '  pass', 'func b():', '  print(1)', '  print(2)', 'func c():', '  pass'].join('\n');
    const stats = lineStats(before, after);
    expect(stats.added).toBe(2);
    expect(stats.removed).toBe(1);
  });

  it('reports an unchanged write as unchanged', () => {
    const stats = lineStats('same\nlines', 'same\nlines');
    expect(stats).toMatchObject({ added: 0, removed: 0, unchanged: true });
    expect(formatLineStats(stats)).toBe(' (unchanged)');
  });

  it('falls back to an approximate count on huge rewrites', () => {
    // 5000 行大改：超过 LCS 上限，只给量级，并标 ~ 提醒读者
    const before = Array.from({ length: 5000 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 5000 }, (_, i) => `new ${i}`).join('\n');
    const stats = lineStats(before, after);
    expect(stats.approximate).toBe(true);
    expect(stats.added).toBe(5000);
    expect(stats.removed).toBe(5000);
    expect(formatLineStats(stats)).toContain('~+');
  });

  it('treats a moved line as one removal plus one addition', () => {
    // 多重集差本来就分不清"移动"；这里只保证数字不算成 0
    const stats = lineStats('a\nb\nc', 'b\nc\na');
    expect(stats.added).toBeGreaterThan(0);
    expect(stats.removed).toBeGreaterThan(0);
  });
});
