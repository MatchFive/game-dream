import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readActivity, readSessionFile, scanMarkers } from '../src/activity.js';
import { listRequests, requestsDirs } from '../src/requests.js';

function project(): string {
  return mkdtempSync(join(tmpdir(), 'gamedream-activity-'));
}

describe('project activity', () => {
  it('reads the plan, the last turn and the markers on disk', () => {
    const root = project();
    mkdirSync(join(root, '.gamedream'), { recursive: true });
    writeFileSync(
      join(root, '.gamedream', 'plan.json'),
      JSON.stringify({
        items: [
          { title: 'grid', status: 'done' },
          { title: 'lingmai', status: 'active' },
        ],
        updatedAt: '2026-11-29T06:00:00.000Z',
      }),
      'utf8',
    );
    const event = (value: Record<string, unknown>) => JSON.stringify(value);
    writeFileSync(
      join(root, '.gamedream', 'session.jsonl'),
      [
        event({ type: 'turn/start', step: 0 }),
        event({ type: 'step/end', step: 1 }),
        event({ type: 'tool/result', tool: 'read_file', ok: true, content: '' }),
        event({ type: 'step/end', step: 2 }),
        event({ type: 'tool/result', tool: 'edit_file', ok: true, content: '' }),
        event({ type: 'tool/result', tool: 'verify', ok: false, content: 'G1 fail' }),
        // 上一轮的痕迹不该算进"最近一轮"
        event({ type: 'turn/start', step: 0 }),
      ].join('\n'),
      'utf8',
    );
    mkdirSync(join(root, 'modules', 'system.survivor', 'src'), { recursive: true });
    writeFileSync(
      join(root, 'modules', 'system.survivor', 'src', 'survivor.gd'),
      'print("GAMEDREAM_DANTIAN_OK")\nprint("GAMEDREAM_LINGMAI_OK")\nprint("GAMEDREAM_NOT_A_MARKER_THAT_IS_LONG")\n',
      'utf8',
    );

    const activity = readActivity(root);
    expect(activity.plan).toHaveLength(2);
    expect(activity.plan[1]?.status).toBe('active');
    // 第二个 turn/start 之后没有 step，所以"最近一轮"是空的；这里断言它没把上一轮算进来
    expect(activity.run?.steps).toBe(0);
    expect(activity.run?.finished).toBeUndefined();
    expect(activity.markers).toEqual([
      'GAMEDREAM_DANTIAN_OK',
      'GAMEDREAM_LINGMAI_OK',
      'GAMEDREAM_NOT_A_MARKER_THAT_IS_LONG',
    ]);
  });

  it('summarises the latest turn and its failed tools', () => {
    const root = project();
    mkdirSync(join(root, '.gamedream'), { recursive: true });
    const event = (value: Record<string, unknown>) => JSON.stringify(value);
    writeFileSync(
      join(root, '.gamedream', 'session.jsonl'),
      [
        event({ type: 'turn/start', step: 0 }),
        event({ type: 'step/end', step: 1 }),
        event({ type: 'tool/result', tool: 'edit_file', ok: true, content: '' }),
        event({ type: 'tool/result', tool: 'edit_file', ok: true, content: '' }),
        event({ type: 'tool/result', tool: 'compose', ok: false, content: 'no templates' }),
        event({ type: 'step/end', step: 2 }),
        event({ type: 'turn/end', finished: false, steps: 2 }),
      ].join('\n'),
      'utf8',
    );
    const run = readActivity(root).run;
    expect(run?.steps).toBe(2);
    expect(run?.finished).toBe(false);
    expect(run?.tools).toEqual([
      { tool: 'edit_file', count: 2 },
      { tool: 'compose', count: 1 },
    ]);
    expect(run?.failures).toEqual(['compose']);
    expect(run?.recent[0]?.tool).toBe('compose');
  });

  it('does not crash on a project with no traces', () => {
    const root = project();
    const activity = readActivity(root);
    expect(activity.plan).toEqual([]);
    expect(activity.run).toBeUndefined();
    expect(activity.markers).toEqual([]);
    expect(scanMarkers(root)).toEqual([]);
  });
});

describe('request locations', () => {
  it('reads requests from both game/requests and requests', () => {
    const root = project();
    mkdirSync(join(root, 'game', 'requests'), { recursive: true });
    mkdirSync(join(root, 'requests'), { recursive: true });
    const record = (id: string, updatedAt: string) => ({
      schema: 1,
      id,
      title: id,
      prompt: 'build a town',
      createdAt: updatedAt,
      updatedAt,
      status: 'open',
      scenes: [],
      batches: [],
      exports: [],
      acceptance: [],
      constraints: [],
    });
    writeFileSync(
      join(root, 'game', 'requests', 'studio-one.json'),
      JSON.stringify(record('studio-one', '2026-11-29T05:00:00.000Z')),
      'utf8',
    );
    writeFileSync(
      join(root, 'requests', 'cli-one.json'),
      JSON.stringify(record('cli-one', '2026-11-29T06:00:00.000Z')),
      'utf8',
    );
    // 同名 id 只算一条（先扫到 game/requests）
    writeFileSync(
      join(root, 'requests', 'studio-one.json'),
      JSON.stringify(record('studio-one', '2026-11-29T07:00:00.000Z')),
      'utf8',
    );

    expect(requestsDirs(root)).toHaveLength(2);
    const ids = listRequests(root).map((item) => item.id);
    expect(ids).toEqual(['cli-one', 'studio-one']);
  });
});

/**
 * 截断只该影响"流水"，不该影响"统计"。
 *
 * 现场：一轮 2381 条事件，页面只回最后 200 条，于是"本轮总结"把 8 个文件的改动
 * 报成 1 个——人看到的就是"400 步只动了一个文件"，而真实原因是它还写了 6 个文件到
 * 不生效的镜像目录。两件事得能分开看。
 */
describe('session transcript truncation', () => {
  it('keeps the full change list when entries are cut to the tail', () => {
    const root = project();
    mkdirSync(join(root, '.gamedream'), { recursive: true });
    const event = (value: Record<string, unknown>) => JSON.stringify(value);
    const lines = [
      event({
        type: 'assistant/tool_calls',
        content: '',
        calls: [{ id: 'c1', name: 'write_file', arguments: '{"path":"game/player.gd"}' }],
      }),
      event({
        type: 'tool/result',
        tool: 'write_file',
        ok: true,
        content: 'Wrote 100 bytes to game/player.gd (+8 −2 lines)',
      }),
    ];
    // 后面塞一堆无关事件，把写入挤出 limit 窗口
    for (let index = 0; index < 40; index += 1) {
      lines.push(event({ type: 'step/start', step: index + 2 }));
      lines.push(event({
        type: 'assistant/tool_calls',
        content: '',
        calls: [{ id: `r${index}`, name: 'read_file', arguments: `{"path":"src/f${index}.gd"}` }],
      }));
      lines.push(event({ type: 'tool/result', tool: 'read_file', ok: true, content: 'lines 1-1 of 1' }));
    }
    writeFileSync(join(root, '.gamedream', 'session.jsonl'), lines.join('\n'), 'utf8');

    const transcript = readSessionFile(join(root, '.gamedream', 'session.jsonl'), 10);
    expect(transcript.entries.length).toBe(10);
    expect(transcript.truncated).toBe(true);
    expect(transcript.changes).toEqual([{ path: 'game/player.gd', added: 8, removed: 2 }]);
  });
});
