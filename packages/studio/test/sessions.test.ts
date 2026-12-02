import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listRounds, readRound, sessionFileFor, writeRoundMeta } from '../src/sessions.js';
import { previousRoundHandoff } from '../src/agent.js';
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

/**
 * 重跑必须带上"上一轮做过什么"。
 *
 * 同一条需求跑了 6 轮，每轮 prompt 一模一样、session 不复用，于是
 * modules/system.survivor/src/ 里并排留下 6 个各做一半的 loader，
 * 人看到的是"400 步只动了一个文件"。
 */
describe('retry handoff', () => {
  const root = (): string => mkdtempSync(join(tmpdir(), 'gamedream handoff '));

  it('carries the files the previous round changed into the next prompt', () => {
    const dir = root();
    const id = 'agent-test-1';
    const sessions = join(dir, '.gamedream', 'studio', 'sessions');
    mkdirSync(sessions, { recursive: true });
    // 存在性靠 .json 判断，内容靠 .jsonl 解析（sessions.ts 的分工）
    writeFileSync(sessionFileFor(dir, id), '{}', 'utf8');
    writeFileSync(
      join(sessions, `${id}.jsonl`),
      [
        JSON.stringify({
          type: 'assistant/tool_calls',
          content: '',
          calls: [{
            id: 'c1',
            name: 'write_file',
            arguments: '{"path":"modules/system.survivor/src/arena.gd"}',
          }],
        }),
        JSON.stringify({
          type: 'tool/result',
          tool: 'write_file',
          ok: true,
          content: 'Wrote 900 bytes to modules/system.survivor/src/arena.gd (+33 −3 lines)',
        }),
        JSON.stringify({
          type: 'assistant/tool_calls',
          content: '',
          calls: [{
            id: 'c2',
            name: 'edit_file',
            arguments: '{"path":"modules/system.survivor/src/survivor.gd"}',
          }],
        }),
        JSON.stringify({
          type: 'tool/result',
          tool: 'edit_file',
          ok: true,
          content: 'edited modules/system.survivor/src/survivor.gd (1 match) (+2 −0 lines)',
        }),
        JSON.stringify({ type: 'turn/end', finished: false, steps: 400, reason: 'stalled' }),
      ].join('\n'),
      'utf8',
    );

    const handoff = previousRoundHandoff(dir, {
      candidates: [{ id }],
    } as never);
    expect(handoff).toContain('modules/system.survivor/src/arena.gd');
    expect(handoff).toContain('modules/system.survivor/src/survivor.gd');
    expect(handoff).toContain('+33');
    // 要说清上一轮为什么停：是空转，不是"步数用完了"
    expect(handoff).toContain('没有改动文件');
    // 并且明确要求"接着改已有的，不要新建同类文件"
    expect(handoff).toContain('不要新建同类文件');
  });


  it('does not carry mirror writes into the next round', () => {
    const dir = root();
    const id = 'agent-test-2';
    const sessions = join(dir, '.gamedream', 'studio', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(sessionFileFor(dir, id), '{}', 'utf8');
    writeFileSync(
      join(sessions, `${id}.jsonl`),
      [
        JSON.stringify({
          type: 'assistant/tool_calls',
          content: '',
          calls: [{
            id: 'c1',
            name: 'write_file',
            arguments: '{"path":"modules/system.survivor/src/survivor.gd"}',
          }],
        }),
        JSON.stringify({
          type: 'tool/result',
          tool: 'write_file',
          ok: true,
          content: 'Wrote 900 bytes to modules/system.survivor/src/survivor.gd (+29 −13 lines)',
        }),
        JSON.stringify({
          type: 'assistant/tool_calls',
          content: '',
          calls: [{
            id: 'c2',
            name: 'write_file',
            arguments: '{"path":".gamedream/modules/system.survivor/src/arena_stage.gd"}',
          }],
        }),
        JSON.stringify({
          type: 'tool/result',
          tool: 'write_file',
          ok: true,
          content: 'Wrote 900 bytes to .gamedream/modules/system.survivor/src/arena_stage.gd (new file, +529 lines)',
        }),
        JSON.stringify({ type: 'turn/end', finished: false, steps: 80, reason: 'no-write' }),
      ].join('\n'),
      'utf8',
    );

    const handoff = previousRoundHandoff(dir, { candidates: [{ id }] } as never);
    // 镜像里的改动不生效，不能出现在"接着改这些文件"里——现场就是这么把下一轮带偏的
    expect(handoff).not.toContain('arena_stage.gd');
    expect(handoff).toContain('modules/system.survivor/src/survivor.gd');
    expect(handoff).toContain('1 次写入落在 .gamedream/');
    expect(handoff).toContain('没有生效');
  });

  it('stays empty when there is no previous round to hand off', () => {
    expect(previousRoundHandoff(root(), { candidates: [{ id: 'missing-1' }] } as never)).toBe('');
  });
});
