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
});
