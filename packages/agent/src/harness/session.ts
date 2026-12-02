import { createHash } from 'node:crypto';
import type { ChatMessage, ChatToolCall } from '../types.js';
import { WRITE_TOOLS } from './tool-kinds.js';

export type SessionEvent =
  | { type: 'user/message'; content: string }
  /**
   * 框架自己对模型说的话（"别再读了"、"计划还没写"、"不能收工"）。
   *
   * 以前这些都写成 user/message，于是会话里显示成"你"说的话——用户看到
   * "You have enough context. Stop reading files." 会以为是自己说的，
   * 也看不出这是系统在纠正 agent。
   */
  | { type: 'system/nudge'; content: string; kind?: string }
  | { type: 'assistant/message'; content: string }
  | { type: 'assistant/tool_calls'; content: string; calls: ChatToolCall[] }
  | { type: 'tool/result'; tool: string; ok: boolean; content: string; callId?: string }
  | { type: 'turn/start'; step: number }
  | { type: 'step/start'; step: number }
  | { type: 'step/end'; step: number }
  | { type: 'turn/end'; finished: boolean; steps: number; reason?: string }
  | { type: 'session/compact'; messages: ChatMessage[] }
  /** 循环守卫拦下的动作：留档给前端，也方便事后解释"它为什么停了" */
  | { type: 'guard/fire'; kind: string; step: number; tool?: string; refStep?: number };

export interface SessionCheckpoint {
  id: string;
  label: string;
  eventIndex: number;
  messageIndex: number;
  createdAt: string;
}

export interface SessionGeneration {
  type: 'session/generation';
  generation: number;
  parentGeneration?: number;
  parentCheckpoint?: string;
  createdAt: string;
}

export type SessionEventListener = (event: SessionEvent) => void;


function projectMessages(events: SessionEvent[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const event of events) {
    if (event.type === 'user/message') messages.push({ role: 'user', content: event.content });
    // 提醒对模型来说仍然是 user 消息（协议里只有 user/assistant/tool 三种角色），
    // 但存档里区分开，界面上才不必假装是用户说的
    else if (event.type === 'system/nudge') messages.push({ role: 'user', content: event.content });
    else if (event.type === 'assistant/message') {
      messages.push({ role: 'assistant', content: event.content });
    } else if (event.type === 'assistant/tool_calls') {
      messages.push({
        role: 'assistant',
        content: event.content,
        toolCalls: event.calls,
      });
    } else if (event.type === 'tool/result') {
      messages.push(
        event.callId
          ? {
              role: 'tool',
              content: event.content,
              toolCallId: event.callId,
              name: event.tool,
            }
          : {
              role: 'user',
              content: `Tool ${event.tool} result (${event.ok ? 'ok' : 'error'}):\n${event.content}`,
            },
      );
    } else if (event.type === 'session/compact') {
      messages.splice(0, messages.length, ...event.messages);
    }
  }
  return messages;
}

/**
 * Append-only session log with a model-message projection.
 *
 * The system prompt is kept outside the mutable transcript so a provider can
 * reuse the same byte-stable prefix across steps. Events preserve facts for
 * replay/telemetry; only message events project into the model request.
 */
export class AgentSession {
  readonly system: string;
  events: SessionEvent[] = [];
  checkpoints: SessionCheckpoint[] = [];
  generation = 1;
  parentGeneration?: number;
  parentCheckpoint?: string;
  generationCreatedAt = new Date().toISOString();
  private readonly initialUser: ChatMessage;
  private readonly listeners = new Set<SessionEventListener>();

  constructor(system: string, user: string) {
    this.system = system;
    this.initialUser = { role: 'user', content: user };
    this.events.push({ type: 'user/message', content: user });
  }

  onEvent(listener: SessionEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private push(event: SessionEvent): void {
    this.events.push(event);
    for (const listener of this.listeners) listener(event);
  }

  get messages(): ChatMessage[] {
    return projectMessages(this.events);
  }

  appendAssistant(content: string): void {
    this.push({ type: 'assistant/message', content });
  }

  appendAssistantToolCalls(content: string, calls: ChatToolCall[]): void {
    this.push({ type: 'assistant/tool_calls', content, calls });
  }

  appendTool(content: string, tool = 'tool', ok = true, callId?: string): void {
    this.push({ type: 'tool/result', tool, ok, content, callId });
  }

  appendUser(content: string): void {
    this.push({ type: 'user/message', content });
  }

  /** 框架的提醒/纠正：进模型上下文，但不算"用户说的话" */
  appendNudge(content: string, kind?: string): void {
    this.push({ type: 'system/nudge', content, ...(kind ? { kind } : {}) });
  }

  record(kind: 'turn/start' | 'step/start' | 'step/end', step: number): void {
    this.push({ type: kind, step });
  }

  /**
   * `reason` 说明这一轮为什么结束：
   * - `finished`：agent 自己调了 finish 且验收通过
   * - `max-steps`：步数用尽（**不代表失败，也不代表做完**，是最需要人看的情况）
   * - `budget`：token/调用预算用尽
   */
  /**
   * 记一条"守卫拦下了什么"。
   *
   * 必须落盘：否则用户只看到它卡住，不知道是被保护机制拦了。
   * 前端把它显示成一条黄色提示。
   */
  recordGuard(kind: string, step: number, detail: Record<string, unknown> = {}): void {
    this.push({ type: 'guard/fire', kind, step, ...detail });
  }

  recordTurnEnd(finished: boolean, steps: number, reason?: string): void {
    this.push({ type: 'turn/end', finished, steps, ...(reason ? { reason } : {}) });
  }

  requestMessages(): ChatMessage[] {
    return [{ role: 'system', content: this.system }, ...this.messages];
  }

  transcript(): string {
    return this.messages
      .map((message) => `${message.role.toUpperCase()}: ${message.content}`)
      .join('\n\n');
  }

  prefixHash(): string {
    return createHash('sha256').update(this.system).digest('hex');
  }

  charCount(): number {
    return this.messages.reduce((total, message) => total + message.content.length, 0);
  }

  /**
   * 这一轮**真的改过什么**——压缩时唯一必须留住的事实。
   *
   * 原来压缩只留 initialUser + 最近 16 条，工具历史和计划全没了。现场 400 步里
   * 压缩了 31 次：每次压完模型都不记得自己写过哪个文件，于是重新探索一遍，
   * 再压一次——一个自己喂自己的循环。工作日志从 events 里重新合成，
   * 压多少次都不会丢。
   */
  /**
   * 已经看过什么——压缩时和工作日志一起留下。
   *
   * 现场：80 步里压了 4 次（第 26/44/53/64 步），每次压完模型都忘了刚才读过哪些片段，
   * 于是重新读：`survivor.gd` 被读了 10 次、`arena_world_loader.gd` 6 次（还撞了 3 次
   * 重复调用拒绝）。压缩只记"改过什么"不够，还得记"看过什么"，否则等于逼它重读。
   */
  private readLog(): string {
    const pending = new Map<string, { name: string; args: Record<string, unknown> }>();
    const ranges = new Map<string, Array<[number, number]>>();
    /**
     * 已经列过哪些目录、各有几项。
     *
     * 全项目统计里 `list_files` 被调了 823 次，其中 212 次是同参重复——压一次就忘了
     * 刚列过什么，于是重新列。read_file 有区间记录，目录也得有。
     */
    const listings = new Map<string, number>();
    const notes: string[] = [];
    for (const event of this.events) {
      if (event.type === 'assistant/tool_calls') {
        for (const call of event.calls) {
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(call.arguments || '{}') as unknown;
            if (typeof parsed === 'object' && parsed !== null) args = parsed as Record<string, unknown>;
          } catch {
            // 参数坏了就记个空对象，不影响其它条目
          }
          pending.set(call.id, { name: call.name, args });
        }
        continue;
      }
      if (event.type !== 'tool/result' || !event.ok || !event.callId) continue;
      const call = pending.get(event.callId);
      const path = typeof call?.args.path === 'string' ? call.args.path : '';
      if (call?.name === 'read_file' && path) {
        const from = Number(call.args.offset ?? 1) || 1;
        const limit = Number(call.args.limit ?? 800) || 800;
        const list = ranges.get(path) ?? [];
        list.push([from, from + limit - 1]);
        ranges.set(path, list);
      } else if (call?.name === 'outline' && path) {
        notes.push(`outline ${path}`);
      } else if (call?.name === 'grep') {
        const hits = /--- (\d+) match/.exec(event.content)?.[1];
        const pattern = String(call.args.pattern ?? '').slice(0, 40);
        if (pattern) notes.push(`grep "${pattern}" → ${hits ?? '?'} hit(s)`);
      } else if (call?.name === 'list_files') {
        const dir = path || '.';
        listings.set(dir, event.content.split('\n').filter((line) => line.trim().length > 0).length);
      } else if (call?.name === 'glob') {
        const files = /--- (\d+) file/.exec(event.content)?.[1];
        const pattern = String(call.args.pattern ?? '').slice(0, 40);
        if (pattern) notes.push(`glob "${pattern}" → ${files ?? '?'} file(s)`);
      }
    }
    const lines: string[] = [];
    for (const [path, list] of [...ranges.entries()].slice(-8)) {
      const shown = list.slice(-3).map(([from, to]) => `${from}-${to}`).join(', ');
      const extra = list.length > 3 ? ` (+${list.length - 3} earlier)` : '';
      lines.push(`- ${path}: lines ${shown}${extra}`);
    }
    for (const [dir, count] of [...listings.entries()].slice(-5)) {
      lines.push(`- listed ${dir}: ${count} entries`);
    }
    for (const note of notes.slice(-4)) lines.push(`- ${note}`);
    if (lines.length === 0) return '';
    return ['[Already read this turn — do not re-read to rediscover it]', ...lines].join('\n');
  }

  private workLog(): string {
    const changes = new Map<string, { added: number; removed: number }>();
    let lastGate = '';
    let todos = '';
    for (const event of this.events) {
      if (event.type !== 'tool/result' || !event.ok) continue;
      if (WRITE_TOOLS.has(event.tool)) {
        const path = /(?:to|edited)\s+([^\s(]+)/.exec(event.content)?.[1];
        if (!path) continue;
        const stats = /\+(\d+)\s+[−-](\d+)/.exec(event.content);
        const current = changes.get(path) ?? { added: 0, removed: 0 };
        current.added += Number(stats?.[1] ?? 0);
        current.removed += Number(stats?.[2] ?? 0);
        changes.set(path, current);
      } else if (event.tool === 'verify' || event.tool === 'run_game') {
        lastGate = `${event.tool}: ${event.content.split('\n')[0].slice(0, 160)}`;
      } else if (event.tool === 'todo_write') {
        todos = event.content.slice(0, 500);
      }
    }
    if (changes.size === 0 && !lastGate && !todos) return '';
    const lines = ['[Work already done in this turn — do not redo it]'];
    if (changes.size > 0) {
      lines.push('Files changed:');
      const entries = [...changes.entries()].slice(-12);
      for (const [path, stats] of entries) {
        lines.push(`  ${path} (+${stats.added} −${stats.removed})`);
      }
      if (changes.size > entries.length) lines.push(`  … ${changes.size - entries.length} more`);
    }
    if (lastGate) lines.push(`Last gate run — ${lastGate}`);
    if (todos) lines.push(`Current plan:\n${todos}`);
    return lines.join('\n');
  }

  /**
   * Keep the stable initial user request and the newest exchange, replacing
   * older tool output with a small summary. This intentionally breaks the
   * cache only when the context budget is actually exceeded.
   */
  compact(maxChars = 80_000): boolean {
    if (this.charCount() <= maxChars || this.messages.length <= 8) return false;
    const recent = this.messages.slice(-16);
    const log = [this.workLog(), this.readLog()].filter(Boolean).join('\n\n');
    this.push({
      type: 'session/compact',
      messages: [
        this.initialUser,
        {
          role: 'user',
          content:
            '[Earlier tool history compacted to fit the context budget. '
            + 'Re-read a file only when you need its exact text.]'
            + (log ? `\n\n${log}` : ''),
        },
        ...recent,
      ],
    });
    return true;
  }

  fork(checkpointId?: string): AgentSession {
    const fork = checkpointId === undefined
      ? AgentSession.restore(this.system, this.messages)
      : (() => {
          const checkpoint = this.checkpointFor(checkpointId);
          return AgentSession.restore(
            this.system,
            this.messages.slice(0, checkpoint.messageIndex),
          );
        })();
    fork.generation = this.generation + 1;
    fork.parentGeneration = this.generation;
    fork.parentCheckpoint = checkpointId;
    fork.generationCreatedAt = new Date().toISOString();
    return fork;
  }

  checkpoint(label = ''): SessionCheckpoint {
    const checkpoint: SessionCheckpoint = {
      id: `cp-${this.checkpoints.length + 1}`,
      label,
      eventIndex: this.events.length,
      messageIndex: this.messages.length,
      createdAt: new Date().toISOString(),
    };
    this.checkpoints.push(checkpoint);
    return checkpoint;
  }

  rewind(checkpointId: string): SessionCheckpoint {
    const checkpoint = this.checkpointFor(checkpointId);
    const eventIndex = Math.min(checkpoint.eventIndex, this.events.length);
    this.events = this.events.slice(0, eventIndex);
    this.checkpoints = this.checkpoints.slice(
      0,
      this.checkpoints.findIndex((entry) => entry.id === checkpointId) + 1,
    );
    return checkpoint;
  }

  private checkpointFor(checkpointId: string): SessionCheckpoint {
    const checkpoint = this.checkpoints.find((entry) => entry.id === checkpointId);
    if (!checkpoint) throw new Error(`unknown checkpoint: ${checkpointId}`);
    return checkpoint;
  }

  static restore(
    system: string,
    messages: ChatMessage[],
    checkpoints: SessionCheckpoint[] = [],
  ): AgentSession {
    const firstUser = messages.find((message) => message.role === 'user');
    const session = new AgentSession(system, firstUser?.content ?? '');
    session.events = messages.map((message) => {
      if (message.role === 'assistant') {
        return message.toolCalls?.length
          ? {
              type: 'assistant/tool_calls',
              content: message.content,
              calls: message.toolCalls,
            }
          : { type: 'assistant/message', content: message.content };
      }
      if (message.role === 'user') {
        return { type: 'user/message', content: message.content };
      }
      return {
        type: 'tool/result',
        tool: message.name ?? 'restored',
        ok: true,
        content: message.content,
        callId: message.toolCallId,
      };
    });
    session.checkpoints = checkpoints.map((checkpoint) => ({ ...checkpoint }));
    return session;
  }

  static fromJSON(
    system: string,
    data: {
      events?: SessionEvent[];
      messages?: ChatMessage[];
      checkpoints?: SessionCheckpoint[];
      generation?: number;
      parentGeneration?: number;
      parentCheckpoint?: string;
      generationCreatedAt?: string;
    },
  ): AgentSession {
    if (!Array.isArray(data.events)) {
      const restored = AgentSession.restore(system, data.messages ?? [], data.checkpoints ?? []);
      restored.applyGeneration(data);
      return restored;
    }
    const firstUser = data.events.find((event) => event.type === 'user/message');
    const session = new AgentSession(
      system,
      firstUser?.type === 'user/message' ? firstUser.content : '',
    );
    session.events = data.events;
    session.checkpoints = (data.checkpoints ?? []).map((checkpoint) => ({ ...checkpoint }));
    session.applyGeneration(data);
    return session;
  }

  private applyGeneration(data: {
    generation?: number;
    parentGeneration?: number;
    parentCheckpoint?: string;
    generationCreatedAt?: string;
  }): void {
    this.generation =
      data.generation !== undefined && Number.isFinite(data.generation)
        ? data.generation
        : 1;
    this.parentGeneration = data.parentGeneration;
    this.parentCheckpoint = data.parentCheckpoint;
    this.generationCreatedAt = data.generationCreatedAt ?? this.generationCreatedAt;
  }

  toJSON(): {
    version: 2;
    system: string;
    prefixHash: string;
    generation: number;
    parentGeneration?: number;
    parentCheckpoint?: string;
    generationCreatedAt: string;
    events: SessionEvent[];
    messages: ChatMessage[];
    checkpoints: SessionCheckpoint[];
  } {
    return {
      version: 2,
      system: this.system,
      prefixHash: this.prefixHash(),
      generation: this.generation,
      parentGeneration: this.parentGeneration,
      parentCheckpoint: this.parentCheckpoint,
      generationCreatedAt: this.generationCreatedAt,
      events: this.events.map((event) => ({ ...event })),
      messages: this.messages.map((message) => ({ ...message })),
      checkpoints: this.checkpoints.map((checkpoint) => ({ ...checkpoint })),
    };
  }

  toJSONL(): string {
    const header: SessionGeneration = {
      type: 'session/generation',
      generation: this.generation,
      parentGeneration: this.parentGeneration,
      parentCheckpoint: this.parentCheckpoint,
      createdAt: this.generationCreatedAt,
    };
    return `${JSON.stringify(header)}\n${this.events.map((event) => JSON.stringify(event)).join('\n')}\n`;
  }

  static fromJSONL(system: string, text: string): AgentSession {
    const records = text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as SessionEvent | SessionGeneration);
    const header = records.find(
      (record): record is SessionGeneration => record.type === 'session/generation',
    );
    const events = records.filter(
      (record): record is SessionEvent => record.type !== 'session/generation',
    );
    const firstUser = events.find((event) => event.type === 'user/message');
    const session = new AgentSession(
      system,
      firstUser?.type === 'user/message' ? firstUser.content : '',
    );
    session.events = events;
    if (header) {
      session.applyGeneration({
        generation: header.generation,
        parentGeneration: header.parentGeneration,
        parentCheckpoint: header.parentCheckpoint,
        generationCreatedAt: header.createdAt,
      });
    }
    return session;
  }
}
