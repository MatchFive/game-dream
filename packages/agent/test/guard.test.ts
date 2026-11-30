import { describe, expect, it } from 'vitest';
import { canonical, LoopGuard, actionHash, resultFingerprint } from '../src/harness/guard.js';

/**
 * 循环治理的三条判定。
 *
 * 起因：一轮 24 步、52 次工具调用、0 处修改——全在读同一批文件。
 * 靠"跑满 N 步就停"收尾既伤正常任务，又拦不住打转。
 */
describe('loop guard', () => {
  it('treats the same call written differently as the same call', () => {
    // 模型经常换个键序/缩进/空字段重新发一遍
    expect(canonical({ path: 'a.gd', limit: 20 })).toBe(canonical({ limit: 20, path: 'a.gd' }));
    expect(canonical({ path: 'a.gd', note: '' })).toBe(canonical({ path: 'a.gd' }));
    expect(actionHash('read_file', { path: 'a.gd' })).not.toBe(actionHash('read_file', { path: 'b.gd' }));
  });

  it('replays the previous result instead of running the same read twice', () => {
    const guard = new LoopGuard({ isRepeatable: () => false });
    expect(guard.before(1, 'read_file', { path: 'a.gd' }).action).toBe('allow');
    guard.after(1, 'read_file', { path: 'a.gd' }, { ok: true, output: 'line 1' });

    const second = guard.before(2, 'read_file', { path: 'a.gd' });
    expect(second.action).toBe('replay');
    if (second.action === 'replay') expect(second.output).toBe('line 1');
  });

  it('rejects on the third attempt with the same arguments', () => {
    const guard = new LoopGuard({ isRepeatable: () => false });
    guard.before(1, 'read_file', { path: 'a.gd' });
    guard.after(1, 'read_file', { path: 'a.gd' }, { ok: true, output: 'x' });
    expect(guard.before(2, 'read_file', { path: 'a.gd' }).action).toBe('replay');
    expect(guard.before(3, 'read_file', { path: 'a.gd' }).action).toBe('reject');
  });

  it('catches A→B→A→B even though no single step repeats', () => {
    const guard = new LoopGuard({ isRepeatable: () => false });
    const run = (step: number, path: string) => {
      const verdict = guard.before(step, 'read_file', { path });
      if (verdict.action === 'allow') guard.after(step, 'read_file', { path }, { ok: true, output: `body ${step}` });
      return verdict.action;
    };
    expect(run(1, 'a')).toBe('allow');
    expect(run(2, 'b')).toBe('allow');
    expect(run(3, 'a')).toBe('replay');   // 同参重复先命中
    expect(run(4, 'b')).toBe('replay');
  });

  it('blocks a cycle made of distinct calls', () => {
    const guard = new LoopGuard({ isRepeatable: () => false, dupWindow: 0 });
    const run = (step: number, path: string, tool = 'read_file') => {
      const verdict = guard.before(step, tool, { path });
      if (verdict.action === 'allow') guard.after(step, tool, { path }, { ok: true, output: `${tool} ${path} ${step}` });
      return verdict.action;
    };
    // dupWindow 0 关掉"同参重复"，只剩周期环
    expect(run(1, 'a', 'read_file')).toBe('allow');
    expect(run(2, 'b', 'list_files')).toBe('allow');
    expect(run(3, 'a', 'read_file')).toBe('allow');
    expect(run(4, 'b', 'list_files')).toBe('replay');
  });

  it('notices when nothing new comes back, even from different calls', () => {
    const guard = new LoopGuard({ isRepeatable: () => false, noProgressWindow: 3 });
    let injected: string | undefined;
    // 第 1 步是"新信息"，之后连续 3 步重复才算打转（窗口 3）
    for (let step = 1; step <= 4; step += 1) {
      // 三个不同目录，但都返回空列表——典型的"换着花样做无用功"
      guard.before(step, 'list_files', { dir: `d${step}` });
      injected = guard.after(step, 'list_files', { dir: `d${step}` }, { ok: true, output: '[]' }) ?? injected;
    }
    expect(injected).toContain('没有拿到任何新信息');
  });

  it('does not fire when the file actually changed between reads', () => {
    const guard = new LoopGuard({ isRepeatable: () => false, noProgressWindow: 2 });
    guard.before(1, 'read_file', { path: 'a.gd' });
    guard.after(1, 'read_file', { path: 'a.gd' }, { ok: true, output: 'old' });
    // 改完再读：同参数但内容是新的，不能判成环
    guard.before(2, 'read_file', { path: 'a.gd' });
    expect(guard.after(2, 'read_file', { path: 'a.gd' }, { ok: true, output: 'new' })).toBeUndefined();
  });

  it('never blocks polling or writes', () => {
    const guard = new LoopGuard({ isRepeatable: (tool) => tool === 'wait' || tool === 'write_file' });
    for (let step = 1; step <= 6; step += 1) {
      expect(guard.before(step, 'wait', { id: 'job-1' }).action).toBe('allow');
      guard.after(step, 'wait', { id: 'job-1' }, { ok: true, output: 'running' });
    }
  });

  it('ignores line-number churn when fingerprinting results', () => {
    expect(resultFingerprint('1| alpha\n2| beta'))
      .toBe(resultFingerprint('  1| alpha\n  2| beta'));
  });
});
