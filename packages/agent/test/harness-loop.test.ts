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
      // 第 1 步还没写文件、闸门也没跑过：这时候不该催收工。
      // 真实 canFinish 就是这个语义（verify 过了 + 改过文件 + 有计划），
      // 这里用 turn 模拟"第 2 步才真的能收工"。
      canFinish: () => ({ ok: turn >= 2 }),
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

  it('nudges finish as soon as the round is actually ready', async () => {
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
      // 闸门已过 + 文件已改 + 有计划：这就是"可以收工"的完整证据，
      // 不该等到步数过半才提醒（现场因此 40 步一个文件一个文件读到预算耗尽）
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    const nudges = result.session.messages.filter(
      (message) => message.role === 'user' && /Call finish now/.test(message.content),
    );
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.content).toMatch(/Do not read more files/);
    // 它的下一句才是关键：做不到的验收项写进总结，不要加机制硬凑
    expect(nudges[0]?.content).toMatch(/cannot be met under the stated rules/);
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
 * 现场 1：400 步、669 次调用、只改 1 个文件，最后一句"步数熔断"什么也没说明。
 * 现场 2：第一版按"连续 30 步没有写入"判定，误杀了一轮分页读 3482 行文件的探索
 * （每步都在读新段落），30 步就停。所以判据必须是"没有新信息"，并且另有一条
 * 宽松的"读了 80 步还没动手"兜底。
 */
describe('AgentLoop read budget and stall', () => {
  /** 固定内容的读工具：内容不随参数变，用来制造"没有新信息" */
  const fixedContentTools: HarnessTool<{ value: string }>[] = [
    {
      name: 'read_file',
      description: 'Read a file',
      async execute() {
        return { ok: true, output: 'lines 1-2 of 2\n  1| same body' };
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

  const providerOf = (name: string, args: (turn: number) => Record<string, unknown>) => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'scripted',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        return scripted(name, args(turn));
      },
    };
    return provider;
  };

  it('still returns read content after the read budget is spent, with a warning', async () => {
    // 每次换路径（避开同参重复），但内容一样 → 不产生新信息
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider: providerOf('read_file', (turn) => ({ path: `src/file-${turn}.gd` })),
      tools: fixedContentTools,
      context: { value: 'ctx' },
      maxSteps: 12,
      stallSteps: 99,
      noWriteLimit: 99,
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

  it('stops when the same information keeps coming back', async () => {
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider: providerOf('read_file', (turn) => ({ path: `src/f${turn}.gd` })),
      tools: fixedContentTools,
      context: { value: 'ctx' },
      maxSteps: 200,
      stallSteps: 4,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    expect(result.stalled).toBe(true);
    expect(result.stopReason).toBe('stalled');
    // 第 1 步读到内容算新信息，第 2-5 步都是同一段 → 第 5 步触发
    expect(result.steps).toBe(5);
    const turnEnd = result.session.events.find((event) => event.type === 'turn/end');
    expect(turnEnd).toMatchObject({ reason: 'stalled' });
  });

  it('does not kill a run that keeps reading new pages of a big file', async () => {
    // 分页读：每页内容都不同 = 有信息增量，不该被判空转
    const pagedTools: HarnessTool<{ value: string }>[] = [{
      name: 'read_file',
      description: 'Read a page',
      async execute(args) {
        return { ok: true, output: `lines ${String(args.offset)}-… body of page ${String(args.offset)}` };
      },
    }];
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider: providerOf('read_file', (turn) => ({ path: 'big.gd', offset: turn * 200 })),
      tools: pagedTools,
      context: { value: 'ctx' },
      maxSteps: 8,
      stallSteps: 3,
      noWriteLimit: 99,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    // 跑满预算而不是被当空转砍掉：8 步都读到了新内容
    expect(result.stalled).toBeUndefined();
    expect(result.stopReason).toBe('max-steps');
    expect(result.steps).toBe(8);
  });

  it('stops a run that explores without ever writing', async () => {
    const pagedTools: HarnessTool<{ value: string }>[] = [{
      name: 'read_file',
      description: 'Read a page',
      async execute(args) {
        return { ok: true, output: `page ${String(args.offset)} content` };
      },
    }];
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider: providerOf('read_file', (turn) => ({ path: 'big.gd', offset: turn * 10 })),
      tools: pagedTools,
      context: { value: 'ctx' },
      maxSteps: 200,
      stallSteps: 99,
      noWriteLimit: 5,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    expect(result.stalled).toBe(true);
    expect(result.stopReason).toBe('no-write');
    expect(result.steps).toBe(5);
  });

  it('does not count a file change as idling', async () => {
    const plan: Array<[string, Record<string, unknown>]> = [
      ['read_file', { path: 'a.gd' }],
      ['todo_write', { items: [{ title: 'x', status: 'active' }] }],
      ['read_file', { path: 'b.gd' }],
      ['read_file', { path: 'c.gd' }],
      ['write_file', { path: 'a.gd', content: 'x' }],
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
      ...fixedContentTools,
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
      maxSteps: 5,
      stallSteps: 3,
      noWriteLimit: 99,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    // 步 1 读（新信息）→ 0；步 2 todo_write（不是信息）→ 1；步 3 读同一内容 → 2；
    // 步 4 还是旧内容 → 3 触发，不必等到第 5 步的写入
    expect(result.stopReason).toBe('stalled');
    expect(result.steps).toBe(4);
  });
});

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
            name: 'todo_write',
            arguments: JSON.stringify({ items: [{ title: `s${turn}`, status: 'active' }] }),
          }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    // 用 todo_write 推进步数：read_file 会撞上研究硬闸，30 步就被结束，
    // 那样只能观测到一次收工提醒，测不出"按间隔重提"。
    const tools: HarnessTool<{ value: string }>[] = [{
      name: 'todo_write',
      description: 'Plan',
      async execute() {
        return { ok: true, output: '1. [>] x' };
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

  /**
   * verify 过了、文件改了，只差一份计划——这是最常见的"磨到步数上限"现场：
   * canFinish 永远是 false，于是"可以收工了"这句提示一次都不会出现，
   * 模型继续把模块里的文件逐个读完。
   */
  it('names the one missing thing when the plan is the only blocker', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'plan-blocker-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `c${turn}`, name: 'read_file', arguments: '{"path":"a.gd"}' }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const tools: HarnessTool<Record<string, never>>[] = [{
      name: 'read_file',
      description: 'Read',
      async execute() {
        // 每次都是新内容：不然会被判成"原地打转"
        return { ok: true, output: `page ${Math.random()}` };
      },
    }];
    const loop = new AgentLoop<Record<string, never>>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: {},
      maxSteps: 14,
      stallSteps: 999,
      nativeTools: true,
      canFinish: () => ({ ok: false, reason: 'call todo_write first to split the request into 3-8 steps, then implement them' }),
    });
    const result = await loop.run();
    const nudges = result.session.events.filter(
      (event) => event.type === 'system/nudge' && event.kind === 'finish-blocked',
    );
    expect(nudges.length).toBeGreaterThan(0);
    expect(String(nudges[0]?.content)).toMatch(/todo_write/);
  });

  /**
   * 闸门全绿、12 个标记全在、diff 也复核完了，它还在做"final confirming run"——
   * 80 步用完一次 finish 都没调。提醒是建议，建议不够就要有闸。
   */
  it('closes the round by itself when the gates are green and nothing changes', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'auto-finish-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        return {
          content: '',
          toolCalls: [{
            id: `c${turn}`,
            name: 'todo_write',
            arguments: JSON.stringify({ items: [{ title: `s${turn}`, status: 'done' }] }),
          }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const tools: HarnessTool<Record<string, never>>[] = [{
      name: 'todo_write',
      description: 'Plan',
      async execute() {
        return { ok: true, output: '1. [x] x' };
      },
    }];
    const loop = new AgentLoop<Record<string, never>>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: {},
      maxSteps: 40,
      stallSteps: 999,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    expect(result.finished).toBe(true);
    expect(result.stopReason).toBe('auto-finished');
    // 10 步没写入就收工：再等下去只是把预算耗在"再确认一遍"上
    expect(result.steps).toBe(10);
    const closed = result.session.events.filter(
      (event) => event.type === 'system/nudge' && event.kind === 'auto-finish',
    );
    expect(closed).toHaveLength(1);
  });

  it('does not auto-finish while a real edit is still landing', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'auto-finish-write-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        // 每隔一步写一个文件：收尾阶段的清理工作不该被自动收工打断
        const write = turn % 2 === 0;
        return {
          content: '',
          toolCalls: [{
            id: `c${turn}`,
            name: write ? 'write_file' : 'todo_write',
            arguments: write ? JSON.stringify({ path: 'a.gd', content: 'x' }) : '{}',
          }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const tools: HarnessTool<Record<string, never>>[] = [
      { name: 'todo_write', description: 'Plan', async execute() { return { ok: true, output: 'plan' }; } },
      { name: 'write_file', description: 'Write', async execute() { return { ok: true, output: 'wrote' }; } },
    ];
    const loop = new AgentLoop<Record<string, never>>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: {},
      maxSteps: 12,
      stallSteps: 999,
      nativeTools: true,
      canFinish: () => ({ ok: true }),
    });
    const result = await loop.run();
    expect(result.stopReason).toBe('max-steps');
  });
});

/**
 * 研究配额：读了 20 步还没动手，就从"提醒"变成"施压"。
 *
 * 现场有一轮 80 步全在读、一次 verify 都没跑，最后靠 no-write 闸止损。
 * 止损是对的，但到第 20 步就该说"下一笔应该是写"。
 */
describe('AgentLoop research pressure', () => {
  it('warns the model that reading is not the deliverable', async () => {
    let turn = 0;
    const tools: HarnessTool<{ value: string }>[] = [{
      name: 'read_file',
      description: 'Read a page',
      async execute(args) {
        return { ok: true, output: `page ${String(args.offset)} content` };
      },
    }];
    const provider: ModelProvider = {
      name: 'research-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        return {
          content: '',
          toolCalls: [{
            id: `c${turn}`,
            name: 'read_file',
            arguments: JSON.stringify({ path: 'big.gd', offset: turn * 10 }),
          }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: { value: 'ctx' },
      maxSteps: 25,
      stallSteps: 99,
      noWriteLimit: 99,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    const reads = result.session.events.filter(
      (event) => event.type === 'tool/result' && event.ok,
    );
    const warned = reads.filter((event) => event.content.includes('research is not the deliverable'));
    expect(warned.length).toBeGreaterThan(0);
    // 前面 20 步不该被唠叨
    expect(reads[5].content).not.toContain('research is not the deliverable');
  });
});

/**
 * 研究硬闸：软提示无效时断开信息供给。
 *
 * 现场：加压提示在第 20/25/30 步各发一次，模型照读不误，一路读到 36 步，
 * 还在 grep 同一个文件的不同关键字。拿不到新内容，它才会去写。
 */
/**
 * 研究硬闸：软提示无效时断开信息供给。
 *
 * 现场：加压提示在第 20/25/30 步各发一次，模型照读不误，一路读到 36 步，
 * 还在 grep 同一个文件的不同关键字。拿不到新内容，它才会去写。
 */
describe('AgentLoop research block', () => {
  const makeTools = (): HarnessTool<{ value: string }>[] => [
    {
      name: 'todo_write',
      description: 'Plan',
      async execute() {
        return { ok: true, output: '1. [>] x' };
      },
    },
    {
      name: 'read_file',
      description: 'Read a page',
      async execute(args) {
        return { ok: true, output: `page ${String(args.offset)} of ${String(args.path)}` };
      },
    },
    {
      name: 'write_file',
      description: 'Write',
      async execute() {
        return { ok: true, output: 'Wrote 3 bytes to game/a.gd (+1 −0 lines)' };
      },
    },
  ];

  const scripted = (name: string, args: Record<string, unknown>) => ({
    content: '',
    toolCalls: [{ id: `c_${Math.random().toString(36).slice(2, 8)}`, name, arguments: JSON.stringify(args) }],
    usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
  });

  it('closes reads once the gate opens, and ends the turn if it keeps trying', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'research-block-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        // 一直读**新**文件：第一批 24 步用计划推进，之后每步一个新文件
        return scripted(
          turn <= 24 ? 'todo_write' : 'read_file',
          turn <= 24
            ? { items: [{ title: 'x', status: 'active' }] }
            : { path: `modules/x/src/f${turn}.gd`, offset: 1 },
        );
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: makeTools(),
      context: { value: 'ctx' },
      maxSteps: 60,
      stallSteps: 999,
      noWriteLimit: 999,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    const reads = result.session.events.filter(
      (event) => event.type === 'tool/result' && event.tool === 'read_file',
    );
    const blocked = reads.filter((event) => !event.ok);
    // 第 6 次是"拒满即结束"那次，同样记为 blocked
    expect(blocked.length).toBe(6);
    expect(blocked.at(-1)?.content).toContain('reading is closed for this turn');
    expect(blocked[0].content).toContain('reading is paused');
    expect(result.stopReason).toBe('no-write');
    expect(result.stalled).toBe(true);
    // 第 25 步开闸 + 5 次拒绝 ≈ 第 30 步结束，远小于 60
    expect(result.steps).toBeLessThanOrEqual(31);
  });

  it('keeps locate tools available while the gate is closed', async () => {
    // 硬闸拦"开新战场"，但定位（grep/outline/list_files）是必要动作，给固定额度。
    // 上一版把定位和阅读混在一起：grep 的 path 是目录，命中不了文件豁免表，
    // 于是它先把配额烧光，反过来把 read_file 也解封了。
    let turn = 0;
    const provider: ModelProvider = {
      name: 'locate-budget-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        if (turn <= 24) return scripted('todo_write', { items: [{ title: 'x', status: 'active' }] });
        // 每次换 pattern，避开同参重复守卫
        return scripted('grep', { pattern: `sym_${turn}`, path: 'modules/x/src' });
      },
    };
    const tools: HarnessTool<{ value: string }>[] = [
      ...makeTools(),
      {
        name: 'grep',
        description: 'Search',
        async execute(args) {
          return { ok: true, output: `modules/x/src/a.gd:1: ${String(args.pattern)}` };
        },
      },
    ];
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools,
      context: { value: 'ctx' },
      maxSteps: 40,
      stallSteps: 999,
      noWriteLimit: 999,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    const greps = result.session.events.filter(
      (event) => event.type === 'tool/result' && event.tool === 'grep',
    );
    // 计数在步末才累加：第 25 步还没过闸线，所以是"1 次免检 + 8 次额度"
    expect(greps.slice(0, 9).every((event) => event.ok)).toBe(true);
    expect(greps[9].ok).toBe(false);
  });

  it('lets a write reset the gate', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'research-reset-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        // 24 步计划 → 第 25/26 步读（被拒）→ 第 27 步写 → 之后 lại 读，应当被允许
        if (turn <= 24) return scripted('todo_write', { items: [{ title: 'x', status: 'active' }] });
        if (turn === 27) return scripted('write_file', { path: 'game/a.gd', content: 'x' });
        if (turn > 27) return scripted('read_file', { path: `modules/x/src/n${turn}.gd`, offset: 1 });
        return scripted('read_file', { path: `modules/x/src/n${turn}.gd`, offset: 1 });
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: makeTools(),
      context: { value: 'ctx' },
      maxSteps: 32,
      stallSteps: 999,
      noWriteLimit: 999,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    const reads = result.session.events.filter(
      (event) => event.type === 'tool/result' && event.tool === 'read_file',
    );
    // 写完之后的读必须能成功：闸只是"催它动手"，不是永久封锁
    expect(reads.at(-1)?.ok).toBe(true);
  });

  it('lets it keep reading a file it already opened, up to the page budget', async () => {
    let turn = 0;
    const provider: ModelProvider = {
      name: 'opened-file-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(): Promise<ChatResult> {
        turn += 1;
        // 前 3 步读 big.gd（建立"已开启"），再用计划把 noWriteSteps 顶到 24
        if (turn <= 3) {
          return scripted('read_file', { path: 'modules/x/src/big.gd', offset: turn * 400 });
        }
        if (turn <= 24) {
          return scripted('todo_write', { items: [{ title: 'x', status: 'active' }] });
        }
        return scripted('read_file', { path: 'modules/x/src/big.gd', offset: turn * 400 });
      },
    };
    const loop = new AgentLoop<{ value: string }>({
      system: 'system',
      initialUser: 'build',
      provider,
      tools: makeTools(),
      context: { value: 'ctx' },
      maxSteps: 32,
      stallSteps: 999,
      noWriteLimit: 999,
      nativeTools: true,
      canFinish: () => ({ ok: false }),
    });
    const result = await loop.run();
    const reads = result.session.events.filter(
      (event) => event.type === 'tool/result' && event.tool === 'read_file',
    );
    // 已开启文件在硬闸期继续被放行（配额 6 次），不是一开闸就断供
    const lateReads = reads.slice(3);
    expect(lateReads[0].ok).toBe(true);
    expect(lateReads[1].ok).toBe(true);
    // 配额用尽后才拒
    expect(lateReads.some((event) => !event.ok)).toBe(true);
  });
});
