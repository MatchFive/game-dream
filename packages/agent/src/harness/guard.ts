import { createHash } from 'node:crypto';

/**
 * 循环治理：不靠"跑满 N 步就停"，靠行为判环。
 *
 * 三个机制互补：
 * - **同参重复**：这一步和前面某步一模一样 → 不执行，回上次结果；
 * - **周期环**：A→B→A→B，单看每步都不重复，合起来是死循环；
 * - **无进展**：步骤不同，但拿回来的东西全是旧的（不同目录都返回空列表）。
 *
 * 只判"动作"不判"上下文"：上下文每步都在追加工具结果，哈希它永远不相同。
 */

/** 参数规范化：键排序、剔除空值。模型常把同样的调用换个键序/缩进写出来。 */
export function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      // 空串/undefined 剔除：模型有时会多带一个空的 comment 字段
      .filter(([, item]) => item !== undefined && item !== null && item !== '')
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function actionHash(tool: string, args: unknown): string {
  return createHash('sha1').update(`${tool}\u0000${canonical(args)}`).digest('hex').slice(0, 16);
}

/**
 * 结果指纹：**只看内容本身**。
 *
 * 一度把 tool 和 args 也拼进去，结果"`list_files a/` 和 `list_files b/` 都返回空列表"
 * 被算成两个不同结果——而这恰恰是无进展最典型的形态（换着花样做无用功）。
 * 行号前缀要去掉，否则"只是行号变了"会被当成新信息。
 */
export function resultFingerprint(output: string): string {
  const normalized = output
    .replace(/^\s*\d+\|/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000);
  return createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

export interface GuardEvent {
  kind: 'dup-call' | 'cycle' | 'no-progress' | 'dup-reject';
  tool: string;
  step: number;
  refStep?: number;
}

export interface GuardOptions {
  /** 多早以前的同参调用还算"重复" */
  dupWindow?: number;
  /** 周期环最长检测到多长的周期（A→B→A→B 是 2） */
  cycleK?: number;
  /** 连续多少步没有新信息算原地打转 */
  noProgressWindow?: number;
  /** 同参第几次尝试起硬拒（1 执行、2 回放、3 拒绝） */
  dupCallHardLimit?: number;
  /** 一个 turn 内最多注入几次（注入本身也占上下文） */
  maxInjections?: number;
  /** 哪些工具允许重复调用（轮询、写文件、verify） */
  isRepeatable?: (tool: string) => boolean;
}

export type GuardVerdict =
  | { action: 'allow' }
  /** 不执行，回放上次的输出 */
  | { action: 'replay'; output: string; ok: boolean; event: GuardEvent }
  /** 不执行，直接报错 */
  | { action: 'reject'; output: string; event: GuardEvent };

export class LoopGuard {
  private readonly dupWindow: number;
  private readonly cycleK: number;
  private readonly noProgressWindow: number;
  private readonly dupCallHardLimit: number;
  private readonly maxInjections: number;
  private readonly isRepeatable: (tool: string) => boolean;

  /** 同参调用 → 上次的输出 */
  private readonly calls = new Map<string, { step: number; output: string; ok: boolean }>();
  /** 同参调用被尝试了多少次（执行/回放/拒绝都算） */
  private readonly attempts = new Map<string, number>();
  /** 最近的动作序列，用来判周期环 */
  private readonly recent: Array<{ step: number; hash: string; tool: string }> = [];
  /** 见过的结果指纹 */
  private readonly seen = new Set<string>();
  private idleStreak = 0;
  private idleNudgedAt = 0;
  private injections = 0;

  readonly events: GuardEvent[] = [];

  constructor(options: GuardOptions = {}) {
    this.dupWindow = options.dupWindow ?? 30;
    this.cycleK = options.cycleK ?? 4;
    this.noProgressWindow = options.noProgressWindow ?? 6;
    this.dupCallHardLimit = options.dupCallHardLimit ?? 3;
    this.maxInjections = options.maxInjections ?? 3;
    this.isRepeatable = options.isRepeatable ?? (() => false);
  }

  /** 执行之前问一句：这一步该不该做 */
  before(step: number, tool: string, args: unknown): GuardVerdict {
    const hash = actionHash(tool, args);
    this.recent.push({ step, hash, tool });
    if (this.recent.length > this.cycleK * 4) this.recent.shift();

    // 轮询、verify、写文件这类重复是正常的，不该被拦
    if (this.isRepeatable(tool)) return { action: 'allow' };

    const previous = this.calls.get(hash);
    const attempt = (this.attempts.get(hash) ?? 0) + 1;
    this.attempts.set(hash, attempt);

    if (previous && step - previous.step <= this.dupWindow) {
      // 第 3 次起硬拒：这个调用已经走不通了，别再试
      if (attempt >= this.dupCallHardLimit) {
        const event: GuardEvent = { kind: 'dup-reject', tool, step, refStep: previous.step };
        this.events.push(event);
        return {
          action: 'reject',
          event,
          output:
            `${tool} 用完全相同的参数已经试过 ${attempt - 1} 次（最早在第 ${previous.step} 步）。`
            + '结果不会再变。换参数、换工具，或者基于已有信息直接给结论。',
        };
      }
      const event: GuardEvent = { kind: 'dup-call', tool, step, refStep: previous.step };
      this.events.push(event);
      return {
        action: 'replay',
        ok: previous.ok,
        event,
        output: previous.output,
        // 回放本身不带提示语：提示由上层拼进 user 消息，工具输出保持原样
      };
    }

    // 周期环：最近 2p 个动作里前半段与后半段完全相同（p 从 2 试到 cycleK）
    for (let period = 2; period <= this.cycleK; period += 1) {
      const window = this.recent.slice(-period * 2);
      if (window.length < period * 2) continue;
      const first = window.slice(0, period).map((item) => item.hash);
      const second = window.slice(period).map((item) => item.hash);
      if (!first.every((value, index) => value === second[index])) continue;
      const event: GuardEvent = { kind: 'cycle', tool, step };
      this.events.push(event);
      return {
        action: 'replay',
        ok: false,
        event,
        output:
          `检测到循环：最近 ${period * 2} 步在重复同一组动作（${window.map((item) => item.tool).join(' → ')}）。`
          + '停止循环，换别的信息源，或直接开始实现。',
      };
    }

    return { action: 'allow' };
  }

  /** 执行之后：记结果、判无进展。返回要注入给模型的话（没有就是 undefined） */
  after(step: number, tool: string, args: unknown, result: { ok: boolean; output: string }): string | undefined {
    const hash = actionHash(tool, args);
    // 轮询/verify 的输出本来就长期不变，拿它们判"没进展"会误伤
    if (this.isRepeatable(tool)) return undefined;
    this.calls.set(hash, { step, output: result.output, ok: result.ok });

    const fingerprint = resultFingerprint(result.output);
    if (this.seen.has(fingerprint)) {
      this.idleStreak += 1;
    } else {
      this.seen.add(fingerprint);
      this.idleStreak = 0;
    }

    if (this.idleStreak >= this.noProgressWindow && step !== this.idleNudgedAt) {
      this.idleNudgedAt = step;
      this.idleStreak = 0;
      this.events.push({ kind: 'no-progress', tool, step });
      return this.injection(
        `最近 ${this.noProgressWindow} 步没有拿到任何新信息（结果都和之前重复）。`
        + '停止检索。基于已有信息开始实现；如果确实缺东西，明确说出缺什么、需要谁提供。',
      );
    }
    return undefined;
  }

  /** 注入也要限额：每插一条 user 消息都在挤占上下文 */
  private injection(message: string): string | undefined {
    if (this.injections >= this.maxInjections) return undefined;
    this.injections += 1;
    return message;
  }
}
