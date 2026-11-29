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
