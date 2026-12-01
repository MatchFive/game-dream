import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactEventForPoll, readEventTail, trimAgentEvent, type EventCursor } from '../src/agent.js';

function line(seq: number, patch: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ seq, at: new Date().toISOString(), type: 'tool/result', tool: 'read_file', ...patch })}\n`;
}

describe('reading the agent event log', () => {
  it('only parses what was appended since last time', () => {
    /**
     * studio 每 300ms 会把整个 .jsonl 读一遍并逐行 parse。跑到几百步时这个文件有好几 MB，
     * 等于每秒全量解析十几次——就这样把 4GB 堆吃满了（跑了 27 分钟 OOM）。
     */
    const dir = mkdtempSync(join(tmpdir(), 'gamedream events '));
    const file = join(dir, 'run.jsonl');
    writeFileSync(file, line(1) + line(2));
    const cursor: EventCursor = { offset: 0 };

    const first = readEventTail(file, cursor);
    expect(first.map((event) => event.seq)).toEqual([1, 2]);
    expect(cursor.offset).toBeGreaterThan(0);

    // 没有新内容：不再返回、也不再读盘
    expect(readEventTail(file, cursor)).toEqual([]);

    appendFileSync(file, line(3));
    const second = readEventTail(file, cursor);
    expect(second.map((event) => event.seq)).toEqual([3]);
  });

  it('waits for a complete line instead of choking on a half-written one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamedream events half '));
    const file = join(dir, 'run.jsonl');
    writeFileSync(file, line(1));
    const cursor: EventCursor = { offset: 0 };
    readEventTail(file, cursor);

    // 子进程正写到一半：没有换行
    appendFileSync(file, '{"seq":2,"at":"2026','');
    expect(readEventTail(file, cursor)).toEqual([]);

    // 写完了，下一轮就能读到
    appendFileSync(file, '-01-01T00:00:00.000Z","type":"tool/result"}\n');
    expect(readEventTail(file, cursor).map((event) => event.seq)).toEqual([2]);
  });

  it('trims huge tool output but keeps the file intact', () => {
    const big = 'x'.repeat(50_000);
    const trimmed = trimAgentEvent({
      seq: 1,
      at: '',
      type: 'tool/result',
      tool: 'read_file',
      content: big,
    } as never);
    expect(String(trimmed.content).length).toBeLessThan(9_000);
    expect(String(trimmed.content)).toContain('已截断');
  });

  /**
   * 轮询快照必须小：之前 /api/agent 一次回 22MB（每批几百个事件带工具输出），
   * 前端每秒拉一次，studio 就是这么把 4GB 堆吃满的。
   */
  it('compacts a polled event down to what the UI draws', () => {
    const event = {
      seq: 7,
      at: '2026-12-01T00:00:00.000Z',
      type: 'tool/result',
      tool: 'read_file',
      ok: true,
      content: 'y'.repeat(5_000),
      args: { path: 'a'.repeat(2_000) },
    } as never;
    const compacted = compactEventForPoll(event);
    expect(compacted.tool).toBe('read_file');
    expect(compacted.ok).toBe(true);
    expect(String(compacted.content).length).toBeLessThan(500);
    // 大块参数不进轮询响应
    expect(compacted.args).toBeUndefined();
  });
});
