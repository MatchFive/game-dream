import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSessionTranscript } from '../src/activity.js';

/**
 * 一轮执行的过程要是能读出来的。
 *
 * 起因：前端只显示统计（"read_file ×32、失败工具 …"）。统计能说明"跑了 24 步"，
 * 说明不了"24 步全在读同一批文件、一个字都没改"——而那正是实际发生的事。
 */
describe('session transcript', () => {
  const write = (lines: unknown[]): string => {
    const root = mkdtempSync(join(tmpdir(), 'gamedream session '));
    mkdirSync(join(root, '.gamedream'), { recursive: true });
    writeFileSync(
      join(root, '.gamedream', 'session.jsonl'),
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    );
    return root;
  };

  it('flattens a turn into ordered entries and pairs results with calls', () => {
    const root = write([
      { type: 'user/message', content: 'Build this game' },
      { type: 'turn/start', step: 0 },
      { type: 'step/start', step: 1 },
      {
        type: 'assistant/tool_calls',
        content: '',
        calls: [
          { id: 'c1', name: 'read_file', arguments: '{"path":"game/a.gd"}' },
          { id: 'c2', name: 'scaffold', arguments: '{}' },
        ],
      },
      { type: 'tool/result', tool: 'read_file', ok: true, content: 'lines 1-3 of 3' },
      { type: 'tool/result', tool: 'scaffold', ok: false, content: 'boom' },
      { type: 'turn/end', finished: false, steps: 1, reason: 'max-steps' },
    ]);

    const { entries, turn } = readSessionTranscript(root);
    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'notice', 'tool', 'tool']);
    expect(entries[2]).toMatchObject({ tool: 'read_file', detail: 'game/a.gd', ok: true });
    // 失败要能看出来：这一条正是"报错"和"没做完"的分界
    expect(entries[3]).toMatchObject({ tool: 'scaffold', ok: false });
    expect(turn).toEqual({ steps: 1, finished: false, reason: 'max-steps' });
  });

  it('drops the compaction pseudo-message but keeps a marker', () => {
    const root = write([
      { type: 'user/message', content: 'do it' },
      { type: 'session/compact', messages: [{ role: 'user', content: '[Earlier tool history compacted to fit]' }] },
      { type: 'user/message', content: '[Earlier tool history compacted to fit the context window]' },
    ]);
    const { entries } = readSessionTranscript(root);
    // 压缩不是用户说的话，不能混进对话流
    expect(entries.filter((entry) => entry.kind === 'user')).toHaveLength(1);
    expect(entries.some((entry) => entry.kind === 'notice')).toBe(true);
  });

  it('picks up how many lines a write changed', () => {
    /**
     * 工具结果里带着 `(+18 −4 lines)`（CLI 算出来的），前端才有东西显示。
     * 这里只验证解析：两种减号（U+2212 / ASCII）都要认，否则 Windows 上会漏。
     */
    const root = write([
      { type: 'user/message', content: '改一下场景表' },
      {
        type: 'assistant/tool_calls',
        content: '',
        calls: [
          { id: 'c1', name: 'write_file', arguments: '{"path":"game/scenes/index.json"}' },
          { id: 'c2', name: 'edit_file', arguments: '{"path":"game/player.gd"}' },
          { id: 'c3', name: 'write_file', arguments: '{"path":"game/bosses.json"}' },
        ],
      },
      { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 3200 bytes to game/scenes/index.json (+18 −4 lines)' },
      { type: 'tool/result', tool: 'edit_file', ok: true, content: 'edited game/player.gd (1 match) (+2 -0 lines)' },
      { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 900 bytes to game/bosses.json (new file, +42 lines)' },
    ]);

    const tools = readSessionTranscript(root).entries.filter((entry) => entry.kind === 'tool');
    expect(tools[0]).toMatchObject({ tool: 'write_file', added: 18, removed: 4 });
    expect(tools[1]).toMatchObject({ tool: 'edit_file', added: 2, removed: 0 });
    expect(tools[2]).toMatchObject({ tool: 'write_file', added: 42, removed: 0 });
  });

  /**
   * 框架自己的提醒（"别再读了"、"计划还没写"）以前写成 user/message，
   * 于是界面上显示成"你"说的——用户看到英文的 You have enough context
   * 会以为是自己的话，也看不出是系统在纠正 agent。
   */
  it('shows harness reminders as system notices, not as the user', () => {
    const root = write([
      { type: 'user/message', content: '继续，做完这个需求' },
      { type: 'system/nudge', content: 'You have enough context. Stop reading files.', kind: 'reading' },
      { type: 'system/nudge', content: 'You have not written a plan yet.', kind: 'plan' },
    ]);
    const { entries } = readSessionTranscript(root);
    expect(entries.filter((entry) => entry.kind === 'user')).toHaveLength(1);
    const notices = entries.filter((entry) => entry.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices[0]?.text).toContain('系统提示');
    expect(notices[0]?.text).toContain('Stop reading files');
  });

  /**
   * finish 的参数就是这一轮的总结：一段话 + 逐条验收证据。
   * 以前它只是工具调用的参数，界面上只看到 "finish" 三个字。
   */
  it('keeps the finish summary and acceptance evidence', () => {
    const root = write([
      { type: 'user/message', content: '做 5 个战斗场景' },
      {
        type: 'assistant/tool_calls',
        content: '',
        calls: [{
          name: 'finish',
          arguments: JSON.stringify({
            summary: '把战斗场景扩到 5 个，并补了打击感。',
            acceptance: [
              { item: '5 个场景可循环切换', evidence: 'run_game 连续 5 次 SCENE_SWITCH' },
              { item: '难度有区分' },
            ],
          }),
        }],
      },
      { type: 'tool/result', tool: 'finish', ok: true, content: '把战斗场景扩到 5 个' },
      { type: 'turn/end', finished: true, steps: 113 },
    ]);
    const { finish, turn } = readSessionTranscript(root);
    expect(turn).toMatchObject({ steps: 113, finished: true });
    expect(finish?.summary).toContain('扩到 5 个');
    expect(finish?.acceptance).toHaveLength(2);
    expect(finish?.acceptance?.[0]).toMatchObject({ item: '5 个场景可循环切换' });
    // 没写 evidence 的那条也要留着（界面上只是点不开）
    expect(finish?.acceptance?.[1]).toEqual({ item: '难度有区分' });
  });

  it('survives a truncated finish payload', () => {
    const root = write([
      { type: 'user/message', content: 'x' },
      {
        type: 'assistant/tool_calls',
        content: '',
        calls: [{ name: 'finish', arguments: '{"summary":"被截断的' }],
      },
      { type: 'turn/end', finished: false, steps: 3, reason: 'max-steps' },
    ]);
    // 总结可以用不了，但会话本身不能因此读不出来
    expect(readSessionTranscript(root).finish).toBeUndefined();
    expect(readSessionTranscript(root).turn?.steps).toBe(3);
  });
});
