import { describe, expect, it } from 'vitest';
import { AgentSession } from '../src/harness/session.js';

describe('AgentSession', () => {
  it('keeps a stable system prefix and append-only messages', () => {
    const session = new AgentSession('system prompt', 'build a game');
    const before = session.prefixHash();
    session.appendAssistant('{"tool":"scaffold"}');
    session.appendTool('Tool result: ok');
    session.appendUser('continue');
    expect(session.prefixHash()).toBe(before);
    expect(session.requestMessages()[0]).toEqual({
      role: 'system',
      content: 'system prompt',
    });
    expect(session.requestMessages().map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'user',
    ]);
  });

  /**
   * 框架的提醒（"别再读了"）在存档里要能和用户的话分开。
   * 以前一律写成 user/message，界面只能显示成"你"，用户以为是自己说的。
   */
  it('records harness nudges separately but still sends them as user text', () => {
    const session = new AgentSession('system', 'build');
    session.appendNudge('Stop reading files.', 'reading');
    const events = session.events as Array<{ type: string; content?: string }>;
    expect(events.filter((event) => event.type === 'system/nudge')).toHaveLength(1);
    // 协议里只有 user/assistant/tool 三种角色，提醒仍然以 user 身份进上下文
    const last = session.requestMessages().at(-1);
    expect(last).toEqual({ role: 'user', content: 'Stop reading files.' });
  });

  it('round-trips a session for resume', () => {
    const session = new AgentSession('system', 'build');
    session.appendAssistant('next');
    const restored = AgentSession.restore('system', session.toJSON().messages);
    expect(restored.requestMessages()).toEqual(session.requestMessages());
    expect(restored.prefixHash()).toBe(session.prefixHash());
  });

  it('compacts old history only after the budget is exceeded', () => {
    const session = new AgentSession('system', 'build');
    expect(session.compact(10)).toBe(false);
    for (let i = 0; i < 20; i += 1) {
      session.appendTool(`long tool output ${i} ${'x'.repeat(50)}`);
    }
    expect(session.compact(100)).toBe(true);
    expect(session.messages.length).toBeLessThan(22);
    expect(session.requestMessages()[0].content).toBe('system');
    expect(session.transcript()).toContain('compact');
  });

  it('forks without mutating the source session', () => {
    const session = new AgentSession('system', 'build');
    session.appendAssistant('next');
    const fork = session.fork();
    fork.appendUser('branch');
    expect(fork.messages.length).toBe(session.messages.length + 1);
    expect(session.messages.length).toBe(2);
  });

  it('creates durable checkpoints, forks from them, and rewinds', () => {
    const session = new AgentSession('system', 'build');
    session.appendAssistant('first');
    const checkpoint = session.checkpoint('after first');
    session.appendAssistant('second');
    session.appendUser('later');
    const fork = session.fork(checkpoint.id);
    expect(fork.messages.map((message) => message.content)).toEqual(['build', 'first']);
    expect(session.messages.map((message) => message.content)).toEqual([
      'build',
      'first',
      'second',
      'later',
    ]);
    session.rewind(checkpoint.id);
    expect(session.messages.map((message) => message.content)).toEqual(['build', 'first']);
    expect(session.checkpoints).toHaveLength(1);
  });

  it('round-trips checkpoints through JSON and fromJSON', () => {
    const session = new AgentSession('system', 'build');
    session.appendAssistant('first');
    const checkpoint = session.checkpoint('saved');
    session.appendAssistant('second');
    const restored = AgentSession.fromJSON('system', session.toJSON());
    expect(restored.checkpoints).toEqual([checkpoint]);
    expect(restored.fork(checkpoint.id).messages.map((message) => message.content)).toEqual([
      'build',
      'first',
    ]);
  });

  it('rejects unknown checkpoints', () => {
    const session = new AgentSession('system', 'build');
    expect(() => session.fork('missing')).toThrow('unknown checkpoint: missing');
    expect(() => session.rewind('missing')).toThrow('unknown checkpoint: missing');
  });

  it('tracks generations through forks and JSONL', () => {
    const session = new AgentSession('system', 'build');
    session.appendAssistant('first');
    const checkpoint = session.checkpoint('branch point');
    const fork = session.fork(checkpoint.id);
    expect(fork.generation).toBe(2);
    expect(fork.parentGeneration).toBe(1);
    expect(fork.parentCheckpoint).toBe(checkpoint.id);

    const second = fork.fork();
    expect(second.generation).toBe(3);
    expect(second.parentGeneration).toBe(2);

    const restored = AgentSession.fromJSONL('system', second.toJSONL());
    expect(restored.generation).toBe(3);
    expect(restored.parentGeneration).toBe(2);
    expect(restored.messages).toEqual(second.messages);
    expect(AgentSession.fromJSON('system', second.toJSON()).generation).toBe(3);
  });

  it('projects an event log into model messages and ignores lifecycle events', () => {
    const session = new AgentSession('system', 'build');
    session.record('turn/start', 0);
    session.record('step/start', 1);
    session.appendAssistant('next');
    session.appendTool('ok', 'scaffold', true);
    session.record('step/end', 1);
    session.recordTurnEnd(true, 1);
    expect(session.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(session.events.some((event) => event.type === 'turn/end')).toBe(true);
  });
});

/**
 * 压缩必须留住"已经改过什么"。
 *
 * 现场 400 步压了 31 次：每次压完模型都不记得自己写过哪个文件，于是重新探索，
 * 再压一次——自己喂自己的死循环。工作日志从 events 合成，压多少次都在。
 */
describe('AgentSession compaction', () => {
  it('keeps a work log of changed files and the plan across compaction', () => {
    const session = new AgentSession('system', '把九天雷池接进战斗流程');
    session.appendAssistant('{"tool":"write_file"}');
    session.appendTool('Wrote 900 bytes to modules/system.survivor/src/arena.gd (+33 −3 lines)', 'write_file', true);
    session.appendAssistant('{"tool":"edit_file"}');
    session.appendTool('edited modules/system.survivor/src/survivor.gd (1 match) (+2 −0 lines)', 'edit_file', true);
    session.appendAssistant('{"tool":"verify"}');
    session.appendTool('G1 pass / G2 fail', 'verify', true);
    session.appendAssistant('{"tool":"todo_write"}');
    session.appendTool('1. [x] loader\n2. [ ] 接出生点 (1/2 done)', 'todo_write', true);
    // 撑爆预算，逼它压缩
    session.appendAssistant('x'.repeat(2000));

    expect(session.compact(200)).toBe(true);
    const compact = session.events.filter((event) => event.type === 'session/compact').at(-1);
    expect(compact).toBeDefined();
    const text = JSON.stringify(compact);
    expect(text).toContain('modules/system.survivor/src/arena.gd');
    expect(text).toContain('+33');
    expect(text).toContain('survivor.gd');
    expect(text).toContain('G1 pass');
    expect(text).toContain('接出生点');
    // 原始需求永远不能被压掉
    expect(text).toContain('把九天雷池接进战斗流程');
  });
});

/**
 * 压缩要留下"看过什么"。
 *
 * 现场 80 步压了 4 次，每次压完都把刚读过的片段忘了：`survivor.gd` 读了 10 次、
 * `arena_world_loader.gd` 6 次，还撞了 3 次重复调用拒绝。只记"改过什么"不够。
 */
describe('AgentSession read log', () => {
  it('keeps which files and line ranges were already read across compaction', () => {
    const session = new AgentSession('system', '接场景');
    session.appendAssistantToolCalls('', [{
      id: 'c1',
      name: 'read_file',
      arguments: JSON.stringify({ path: 'modules/x/src/big.gd', offset: 673, limit: 360 }),
    }]);
    session.appendTool('lines 673-1032 of 3483', 'read_file', true, 'c1');
    session.appendAssistantToolCalls('', [{
      id: 'c2',
      name: 'grep',
      arguments: JSON.stringify({ pattern: 'ART_VIEW_SIZE', path: 'modules/x/src' }),
    }]);
    session.appendTool('--- 4 match(es) in 1 file(s)', 'grep', true, 'c2');
    // compact 要求消息数 > 8 才会动手：补几组调用，再撑爆预算
    for (let index = 0; index < 3; index += 1) {
      session.appendAssistantToolCalls('', [{
        id: `r${index}`,
        name: 'read_file',
        arguments: JSON.stringify({ path: `modules/x/src/p${index}.gd`, limit: 100 }),
      }]);
      session.appendTool('lines 1-100 of 100', 'read_file', true, `r${index}`);
    }
    session.appendAssistant('x'.repeat(2000));

    expect(session.compact(200)).toBe(true);
    const compact = JSON.stringify(
      session.events.filter((event) => event.type === 'session/compact').at(-1),
    );
    expect(compact).toContain('[Already read this turn');
    expect(compact).toContain('modules/x/src/big.gd: lines 673-1032');
    // JSON 里引号会被转义，按片段断言
    expect(compact).toContain('ART_VIEW_SIZE');
    expect(compact).toContain('4 hit(s)');
  });
});

/**
 * 压缩也要留下"列过哪些目录"。
 *
 * 全项目统计：`list_files` 823 次，其中 212 次同参重复。压一次就忘了刚列过什么，
 * 于是重新列——和 read_file 反复重读是同一个病。
 */
describe('AgentSession listing log', () => {
  it('keeps which directories were listed', () => {
    const session = new AgentSession('system', '拆 HUD');
    session.appendAssistantToolCalls('', [{
      id: 'l1',
      name: 'list_files',
      arguments: JSON.stringify({ path: 'modules/system.survivor/src' }),
    }]);
    session.appendTool('survivor.gd\nhud.gd\narena.gd', 'list_files', true, 'l1');
    session.appendAssistantToolCalls('', [{
      id: 'l2',
      name: 'glob',
      arguments: JSON.stringify({ pattern: '**/*.gd' }),
    }]);
    session.appendTool('a.gd\nb.gd\n--- 2 file(s)', 'glob', true, 'l2');
    // compact 要求消息数 > 8
    for (let index = 0; index < 4; index += 1) {
      session.appendAssistantToolCalls('', [{
        id: `r${index}`,
        name: 'read_file',
        arguments: JSON.stringify({ path: `modules/x/p${index}.gd`, limit: 50 }),
      }]);
      session.appendTool('lines 1-50 of 50', 'read_file', true, `r${index}`);
    }
    session.appendAssistant('x'.repeat(2000));

    expect(session.compact(200)).toBe(true);
    const compact = JSON.stringify(
      session.events.filter((event) => event.type === 'session/compact').at(-1),
    );
    expect(compact).toContain('listed modules/system.survivor/src: 3 entries');
    expect(compact).toContain('glob');
    expect(compact).toContain('2 file(s)');
  });
});
