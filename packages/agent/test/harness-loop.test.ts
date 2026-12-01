import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../src/harness/loop.js';
import type { HarnessTool } from '../src/harness/loop.js';
import type { ChatRequest, ChatResult, ModelProvider } from '../src/types.js';

describe('AgentLoop native tools', () => {
  it('executes native tool calls and finish without JSON actions', async () => {
    const toolLog: string[] = [];
    const tools: HarnessTool<{ value: string }>[] = [
      {
        name: 'echo',
        description: 'Echo a value',
        async execute(args) {
          toolLog.push(`echo:${String(args.value)}`);
          return { ok: true, output: `echo ${String(args.value)}` };
        },
      },
      {
        name: 'finish',
        description: 'Finish',
        async execute() {
          toolLog.push('finish');
          return { ok: true, output: 'finished' };
        },
      },
    ];
    let turn = 0;
    const provider: ModelProvider = {
      name: 'native-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(_request: ChatRequest): Promise<ChatResult> {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'call_1', name: 'echo', arguments: '{"value":"ok"}' }],
            usage: { promptTokens: 10, completionTokens: 2, cachedTokens: 5 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'call_2', name: 'finish', arguments: '{}' }],
          usage: { promptTokens: 12, completionTokens: 1, cachedTokens: 8 },
        };
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: { value: 'ctx' },
      maxSteps: 4,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    expect(result.finished).toBe(true);
    expect(result.actions).toEqual(['echo', 'finish']);
    expect(toolLog).toEqual(['echo:ok', 'finish']);
    expect(result.usage.promptTokens).toBe(22);
    expect(result.session.messages.some((message) => message.role === 'tool')).toBe(true);
    expect(result.session.checkpoints.map((checkpoint) => checkpoint.label)).toEqual([
      'step 1',
      'step 2',
    ]);
    // 第 1 步不再插"收工提醒"：4 步的预算里从一开始就催，会让模型跳过功能直接 finish
    expect(result.session.fork('cp-1').messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
    ]);
  });

  it('nudges finish once, and only after half the step budget is spent', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'nudge-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        if (turn <= 4) {
          return {
            content: '',
            toolCalls: [{ id: `call_${turn}`, name: 'echo', arguments: '{}' }],
            usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'call_finish', name: 'finish', arguments: '{}' }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const tools: AgentTool[] = [
      { name: 'echo', description: 'echo', async execute() { return { ok: true, output: 'ok' }; } },
      { name: 'finish', description: 'done', async execute() { return { ok: true, output: 'done' }; } },
    ];
    const loop = new AgentLoop<Record<string, never>>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: {},
      maxSteps: 6,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    const nudges = result.session.messages.filter(
      (message) => message.role === 'user' && /acceptance item/.test(message.content),
    );
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.content).toMatch(/do not finish early/);
  });

  it('does not report success when the finish tool rejects itself', async () => {
    const provider: ModelProvider = {
      name: 'reject-finish',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'finish', arguments: '{}' }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const loop = new AgentLoop<Record<string, never>>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: [
        {
          name: 'finish',
          description: 'done',
          async execute() {
            // 例如缺验收证据、diff 没复核、参数被截断
            return { ok: false, output: 'finish rejected: missing evidence' };
          },
        },
      ],
      context: {},
      maxSteps: 2,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    // 名字叫 finish 不等于完成：工具自己拒绝了就不能报成功
    expect(result.finished).toBe(false);
  });

  it('stops before executing a tool when the token budget is exceeded', async () => {
    let toolCalls = 0;
    const provider: ModelProvider = {
      name: 'budget-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'echo', arguments: '{}' }],
          usage: { promptTokens: 8, completionTokens: 5, cachedTokens: 0 },
        };
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: [{
        name: 'echo',
        description: 'Echo',
        async execute() {
          toolCalls += 1;
          return { ok: true, output: 'echo' };
        },
      }],
      context: { value: 'ctx' },
      maxSteps: 4,
      maxTokens: 10,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    expect(result.finished).toBe(false);
    expect(result.steps).toBe(1);
    expect(result.actions).toEqual([]);
    expect(toolCalls).toBe(0);
    expect(result.budgetExceeded).toEqual({
      kind: 'total-tokens',
      limit: 10,
      used: 13,
    });
  });

  it('stops when the cost budget is exceeded', async () => {
    const provider: ModelProvider = {
      name: 'cost-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'echo', arguments: '{}' }],
          usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0 },
        };
      },
    };
    let tools = 0;
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: [{
        name: 'echo',
        description: 'Echo',
        async execute() {
          tools += 1;
          return { ok: true, output: 'echo' };
        },
      }],
      context: { value: 'ctx' },
      maxSteps: 4,
      maxCostUsd: 0.02,
      costRates: { promptPerToken: 0.001, completionPerToken: 0.002 },
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    expect(result.finished).toBe(false);
    expect(tools).toBe(0);
    expect(result.usage.costUsd).toBeCloseTo(0.02);
    expect(result.budgetExceeded).toEqual({
      kind: 'cost',
      limit: 0.02,
      used: 0.02,
    });
  });

  it('stops when the prompt token budget is exceeded', async () => {
    const provider: ModelProvider = {
      name: 'prompt-budget-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        return {
          content: 'done',
          usage: { promptTokens: 12, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: [],
      context: { value: 'ctx' },
      maxSteps: 4,
      maxPromptTokens: 10,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    expect(result.finished).toBe(false);
    expect(result.budgetExceeded).toEqual({
      kind: 'prompt-tokens',
      limit: 10,
      used: 12,
    });
  });
});

/**
 * 空转治理。
 *
 * 现场：400 步、669 次工具调用、只改了 1 个文件，最后一句"步数熔断"什么也没说明。
 * 两个真实病症都在这里钉住：
 * 1) 读满 10 步之后仍然要读到内容（硬拒只会让模型换路径继续猜，116 次全废）；
 * 2) 连续多步没有改动就提前收工，而不是磨到步数上限。
 */
describe('AgentLoop read budget and stall', () => {
  const readonlyTools: HarnessTool<{ value: string }>[] = [
    {
      name: 'read_file',
      description: 'Read a file',
      async execute(args) {
        return { ok: true, output: `lines 1-2 of 2\n  1| ${String(args.path)}` };
      },
    },
    {
      name: 'write_file',
      description: 'Write a file',
      async execute(args) {
        return { ok: true, output: `Wrote 3 bytes to ${String(args.path)} (+1 −0 lines)` };
      },
    },
  ];

  const scripted = (name: string, args: Record<string, unknown>) => ({
    content: '',
    toolCalls: [{ id: `call_${Math.random().toString(36).slice(2, 8)}`, name, arguments: JSON.stringify(args) }],
    usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
  });

  it('still returns read content after the read budget is spent, with a warning', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'read-budget-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        // 12 步只读，每步换一个路径，避免被判成重复调用
        return scripted('read_file', { path: `src/file-${turn}.gd` });
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: readonlyTools,
      context: { value: 'ctx' },
      maxSteps: 12,
      stallSteps: 99,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    const readResults = result.session.events.filter(
      (event) => event.type === 'tool/result' && event.tool === 'read_file' && event.ok,
    );
    expect(readResults).toHaveLength(12);
    const last = readResults.at(-1);
    expect(last?.content).toContain('[warning]');
    // 内容还在：告警是加在结果前面的，不是把结果换成告警
    expect(last?.content).toContain('lines 1-2 of 2');
  });

  it('stops early when nothing changes for too many steps', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'stall-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        return scripted('read_file', { path: `src/file-${turn}.gd` });
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: readonlyTools,
      context: { value: 'ctx' },
      maxSteps: 200,
      stallSteps: 4,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    expect(result.finished).toBe(false);
    expect(result.stalled).toBe(true);
    expect(result.stopReason).toBe('stalled');
    expect(result.steps).toBe(4);
    const turnEnd = result.session.events.find((event) => event.type === 'turn/end');
    expect(turnEnd).toMatchObject({ reason: 'stalled' });
  });

  it('resets the idle counter only when a file really changes', async () => {
    const plan: Array<[string, Record<string, unknown>]> = [
      ['read_file', { path: 'a.gd' }],
      ['todo_write', { items: [{ title: 'x', status: 'active' }] }],
      ['read_file', { path: 'b.gd' }],
      ['read_file', { path: 'c.gd' }],
      ['write_file', { path: 'a.gd', content: 'x' }],
      ['read_file', { path: 'd.gd' }],
    ];
    let index = 0;
    const provider: ModelProvider = {
      name: 'idle-reset-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        const [name, args] = plan[Math.min(index, plan.length - 1)];
        index += 1;
        return scripted(name, args);
      },
    };
    const tools: HarnessTool<{ value: string }>[] = [
      ...readonlyTools,
      {
        name: 'todo_write',
        description: 'Plan',
        async execute() {
          return { ok: true, output: '1. [>] x' };
        },
      },
    ];
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: { value: 'ctx' },
      maxSteps: 8,
      stallSteps: 3,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    // todo_write 不算进展：读、todo、读 已经是 3 步空转 → 停在第 3 步
    expect(result.stopReason).toBe('stalled');
    expect(result.steps).toBe(3);
  });
});

/**
 * 收工提醒要能重提。
 *
 * 现场 12 轮里 8 轮验收闸门全过，却只有 3 次 finish 调用：模型第 160 步被提醒过一次
 * 没理会，之后一路跑到 400 步。提醒只发一次 = 只有一次机会。
 */
describe('AgentLoop finish nudges', () => {
  it('repeats the finish reminder while verification stays green', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'finish-nudge-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        // 一直在读，但绝不 finish
        return {
          content: '',
          toolCalls: [{
            id: `c${turn}`,
            name: 'read_file',
            arguments: JSON.stringify({ path: `src/f${turn}.gd` }),
          }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const tools: HarnessTool<{ value: string }>[] = [{
      name: 'read_file',
      description: 'Read',
      async execute(args) {
        return { ok: true, output: `lines 1-1 of 1\n  1| ${String(args.path)}` };
      },
    }];
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: { value: 'ctx' },
      maxSteps: 60,
      stallSteps: 999,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    const nudges = result.session.events.filter(
      (event) => event.type === 'system/nudge' && event.kind === 'finish',
    );
    expect(nudges.length).toBeGreaterThan(1);
  });
});
