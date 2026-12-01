import { collectAgentMetrics, diagnoseAgentMetrics, formatAgentMetrics } from '@gamedream/studio';

/**
 * `gamedream report`：Agent 执行情况的体检报告。
 *
 * 之前唯一的反馈是"这一轮失败了"，人得自己去翻几百行工具调用才知道为什么。
 * 这个命令把 `.gamedream/studio` 里已经存着的事实（每轮会话 + 每批报告）
 * 汇总成三样东西：工具成功率、空转构成、按严重度排序的诊断。
 *
 * 它只读，不改工程，也不调用模型。
 */
export interface ReportOptions {
  /** 工程目录（有 .gamedream 的那个） */
  path: string;
  /** 只看某条需求 */
  request?: string;
  /** 只看最近 N 轮 */
  limit?: number;
  /** 只打印 JSON，便于喂给别的工具 */
  json?: boolean;
}

export interface ReportResult {
  text: string;
  ok: boolean;
  findings: number;
}

export function reportCommand(options: ReportOptions): ReportResult {
  const metrics = collectAgentMetrics(options.path, {
    ...(options.request ? { requestId: options.request } : {}),
    ...(options.limit ? { limit: options.limit } : {}),
  });
  if (metrics.totals.rounds === 0) {
    return {
      text: `没有找到执行记录：${options.path}/.gamedream/studio/agent 下没有批次。`
        + '\n先在 Studio 里跑一轮，或确认 --path 指向的是工程目录。',
      ok: false,
      findings: 0,
    };
  }
  const findings = diagnoseAgentMetrics(metrics);
  const text = options.json
    ? `${JSON.stringify({ ...metrics, findings }, null, 2)}\n`
    : `${formatAgentMetrics(metrics)}\n`;
  const high = findings.filter((finding) => finding.severity === 'high').length;
  return { text, ok: high === 0, findings: findings.length };
}
