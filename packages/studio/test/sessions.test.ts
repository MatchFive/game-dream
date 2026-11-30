import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listRounds, readRound, sessionFileFor, writeRoundMeta } from '../src/sessions.js';
import { startStudioServer } from '../src/server.js';

/**
 * 轮次要能分开存、分开看。
 *
 * 起因：所有轮次共写 `<root>/.gamedream/session.json`，下一次执行直接覆盖——
 * 页面上那个"接着改一句话"的对话流，在存储层其实每轮都把上一轮抹掉了。
 */
describe('session rounds', () => {
  const root = (): string => mkdtempSync(join(tmpdir(), 'gamedream rounds '));

  /** 写一轮：meta + 会话文件（内容随意，只要 turn/end 能读出步数） */
  const addRound = (
    dir: string,
    id: string,
    meta: { requestId?: string; prompt: string; startedAt: string },
  ): void => {
    mkdirSync(join(dir, '.gamedream', 'studio', 'sessions'), { recursive: true });
    writeRoundMeta(dir, { id, ...meta });
    const file = sessionFileFor(dir, id).replace(/\.json$/, '.jsonl');
    writeFileSync(
      file,
      [
        { type: 'user/message', content: meta.prompt },
        { type: 'assistant/tool_calls', content: '', calls: [{ name: 'read_file', arguments: '{"path":"a.gd"}' }] },
        { type: 'tool/result', tool: 'read_file', ok: true, content: 'ok' },
        { type: 'turn/end', finished: true, steps: 3 },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
      'utf8',
    );
  };

  it('lists rounds newest first', () => {
    const dir = root();
    addRound(dir, 'run-1', { prompt: '第一轮', startedAt: '2026-11-30T10:00:00.000Z' });
    addRound(dir, 'run-2', { prompt: '第二轮', startedAt: '2026-11-30T11:00:00.000Z' });
    addRound(dir, 'run-3', { prompt: '第三轮', startedAt: '2026-11-30T12:00:00.000Z' });

    expect(listRounds(dir).map((round) => round.id)).toEqual(['run-3', 'run-2', 'run-1']);
  });

  it('scopes rounds to one request', () => {
    const dir = root();
    addRound(dir, 'a-1', { requestId: 'arena', prompt: '场景', startedAt: '2026-11-30T10:00:00.000Z' });
    addRound(dir, 'b-1', { requestId: 'hud', prompt: 'HUD', startedAt: '2026-11-30T11:00:00.000Z' });

    expect(listRounds(dir, 'hud').map((round) => round.id)).toEqual(['b-1']);
    expect(listRounds(dir)).toHaveLength(2);
  });

  it('reads one round without touching the others', () => {
    const dir = root();
    addRound(dir, 'run-1', { requestId: 'arena', prompt: '第一轮', startedAt: '2026-11-30T10:00:00.000Z' });
    addRound(dir, 'run-2', { requestId: 'arena', prompt: '第二轮', startedAt: '2026-11-30T11:00:00.000Z' });

    const round = readRound(dir, 'run-1');
    expect(round.entries[0]).toMatchObject({ kind: 'user', text: '第一轮' });
    expect(round.turn).toMatchObject({ steps: 3, finished: true });
  });

  it('returns an empty transcript for a round that never wrote anything', () => {
    const dir = root();
    expect(readRound(dir, 'missing').entries).toEqual([]);
    expect(listRounds(dir)).toEqual([]);
  });

  it('ignores half-written meta files', () => {
    const dir = root();
    addRound(dir, 'run-1', { prompt: '有效的一轮', startedAt: '2026-11-30T10:00:00.000Z' });
    writeFileSync(join(dir, '.gamedream', 'studio', 'sessions', 'broken.meta.json'), '{ not json', 'utf8');
    expect(listRounds(dir).map((round) => round.id)).toEqual(['run-1']);
  });

  it('serves the round list and one round over HTTP', async () => {
    const dir = root();
    addRound(dir, 'run-1', { requestId: 'arena', prompt: '第一轮', startedAt: '2026-11-30T10:00:00.000Z' });
    addRound(dir, 'run-2', { requestId: 'hud', prompt: 'HUD 那一轮', startedAt: '2026-11-30T11:00:00.000Z' });
    const studio = await startStudioServer({ projectDir: dir, workspaceDir: dir, port: 0 });
    try {
      const all = (await (await fetch(`${studio.url}/api/session`)).json()) as {
        rounds: Array<{ id: string }>;
        entries: Array<{ text?: string }>;
      };
      // 不带参数：给最新的那一轮，同时把列表带上（前端要画选择器）
      expect(all.rounds.map((round) => round.id)).toEqual(['run-2', 'run-1']);
      expect(all.entries[0]?.text).toBe('HUD 那一轮');

      const scoped = (await (await fetch(`${studio.url}/api/session?request=arena`)).json()) as {
        rounds: Array<{ id: string }>;
        roundId?: string;
      };
      expect(scoped.rounds.map((round) => round.id)).toEqual(['run-1']);
      expect(scoped.roundId).toBe('run-1');

      const pinned = (await (await fetch(`${studio.url}/api/session?round=run-1`)).json()) as {
        roundId?: string;
        entries: Array<{ text?: string }>;
      };
      expect(pinned.roundId).toBe('run-1');
      expect(pinned.entries[0]?.text).toBe('第一轮');

      // 没有轮次的工程：退回老的单文件读取，不报错
      const empty = (await (await fetch(`${studio.url}/api/session?request=nothing`)).json()) as {
        rounds: unknown[];
        entries: unknown[];
      };
      expect(empty.rounds).toEqual([]);
      expect(empty.entries).toEqual([]);
    } finally {
      await studio.close();
    }
  }, 20_000);
});
