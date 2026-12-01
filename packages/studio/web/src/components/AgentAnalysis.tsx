import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type { AgentMetricsPayload } from '../api/types';
import { useI18n } from '../i18n';
import { Icon } from './Sprite';

/**
 * 空转病因的文案。
 *
 * 键来自服务端 `WasteKind`（英文枚举），这里只负责显示；分类本身由后端定义，
 * 前端不许自己再发明一套——否则报告和界面会各说各话。
 */
const WASTE_LABELS: Record<string, [string, string]> = {
  readBudget: ['读预算拒绝', 'read budget'],
  dupCall: ['同参重复', 'duplicate call'],
  missingPath: ['路径不存在', 'missing path'],
  missingFile: ['文件/模板缺失', 'missing file'],
  denied: ['权限拒绝', 'denied'],
  scriptError: ['脚本报错', 'script error'],
  editMismatch: ['编辑锚点不匹配', 'edit mismatch'],
  escape: ['路径越界', 'path escape'],
  other: ['其它失败', 'other'],
};

/**
 * 执行分析页签：这一轮/这条需求跑得好不好。
 *
 * 以前只知道"失败了"，要判断为什么得自己翻几百条工具调用。
 * 这里只回答三个问题：成功率多少、空转花在哪、下一步该改什么（诊断）。
 * 数据来自 `.gamedream/studio` 里已有的事实，和 `gamedream report` 同一套口径。
 */
export function AgentAnalysis({ requestId }: { requestId?: string }) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<AgentMetricsPayload>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  /** 全部轮次 / 只看当前需求：同一条需求的重跑趋势比全局更有意义 */
  const [scope, setScope] = useState<'all' | 'request'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const query = scope === 'request' && requestId ? `?request=${encodeURIComponent(requestId)}` : '';
      setData(await api.agentMetrics(query));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setLoading(false);
    }
  }, [scope, requestId]);

  useEffect(() => {
    void load();
  }, [load]);

  const metrics = data?.metrics;
  const findings = data?.findings ?? [];
  const totals = metrics?.totals;

  /** 空转构成：按次数降序，最多 6 类 */
  const waste = useMemo(() => {
    const entries = Object.entries(metrics?.waste ?? {}).filter(([, count]) => count > 0);
    const total = entries.reduce((sum, [, count]) => sum + count, 0);
    return {
      total,
      rows: entries
        .sort((left, right) => right[1] - left[1])
        .slice(0, 6)
        .map(([kind, count]) => ({
          kind,
          count,
          label: WASTE_LABELS[kind] ? WASTE_LABELS[kind][locale === 'zh' ? 0 : 1] : kind,
          share: total > 0 ? count / total : 0,
        })),
    };
  }, [metrics, locale]);

  /** 趋势：前后两段比同一口径，单轮有运气成分 */
  const trend = useMemo(() => {
    const list = metrics?.rounds ?? [];
    if (list.length < 4) return undefined;
    const half = Math.floor(list.length / 2);
    const stat = (rows: typeof list) => {
      const calls = rows.reduce((sum, row) => sum + row.calls, 0);
      const ok = rows.reduce((sum, row) => sum + row.okRate * row.calls, 0);
      const finished = rows.filter((row) => row.finished).length;
      return {
        okRate: calls > 0 ? ok / calls : 0,
        finishRate: rows.length > 0 ? finished / rows.length : 0,
      };
    };
    return { before: stat(list.slice(0, half)), after: stat(list.slice(half)), half };
  }, [metrics]);

  return (
    <div className="verify-grid analysis-grid">
      <section className="inspector-block">
        <div className="inspector-head">
          <span>{t('studio.analysisTitle')}</span>
          <button
            className="icon-btn"
            type="button"
            title={loading ? t('studio.analysisLoading') : t('studio.analysisRefresh')}
            onClick={() => void load()}
            disabled={loading}
          >
            <Icon name="refresh" />
          </button>
        </div>

        <div className="analysis-scope">
          <button
            type="button"
            className={`request-chip ${scope === 'all' ? 'is-active' : ''}`}
            onClick={() => setScope('all')}
          >
            {t('studio.analysisAllRounds')}
          </button>
          <button
            type="button"
            className={`request-chip ${scope === 'request' ? 'is-active' : ''}`}
            onClick={() => setScope('request')}
            disabled={!requestId}
          >
            {t('studio.analysisThisRequest')}
          </button>
        </div>

        {error && <p className="context-path">{error}</p>}
        {!error && !totals && <p className="context-path">{t('studio.analysisEmpty')}</p>}

        {totals && (
          <>
            <div className="inspector-score">
              <strong>{Math.round(totals.okRate * 100)}%</strong>
              <span>{t('studio.analysisToolOk')}</span>
              <small className={totals.okRate >= 0.85 ? 'ok' : totals.okRate >= 0.7 ? '' : 'bad'}>
                {totals.calls} {t('studio.analysisCalls')}
              </small>
            </div>
            <div className="analysis-rows">
              <div>
                <span>{t('studio.analysisRounds')}</span>
                <strong>
                  {totals.finished}/{totals.rounds}
                </strong>
              </div>
              <div>
                <span>{t('studio.analysisWrites')}</span>
                <strong>
                  {totals.effectiveWrites}
                  {totals.mirrorWrites > 0 && (
                    <em className="bad"> · {totals.mirrorWrites} {t('studio.analysisMirror')}</em>
                  )}
                </strong>
              </div>
              <div>
                <span>{t('studio.analysisFiles')}</span>
                <strong>
                  {totals.files} <em>+{totals.added} −{totals.removed}</em>
                </strong>
              </div>
            </div>

            {trend && (
              <div className="analysis-trend">
                <span>{t('studio.analysisTrend')}</span>
                <strong>
                  {t('studio.analysisSuccess')} {Math.round(trend.before.okRate * 100)}% →{' '}
                  {Math.round(trend.after.okRate * 100)}%
                </strong>
                <em>
                  {t('studio.analysisFinish')} {Math.round(trend.before.finishRate * 100)}% →{' '}
                  {Math.round(trend.after.finishRate * 100)}%
                </em>
              </div>
            )}

            {waste.rows.length > 0 && (
              <div className="analysis-waste">
                <div className="analysis-waste-head">
                  <span>{t('studio.analysisWaste')}</span>
                  <span>{waste.total}</span>
                </div>
                {waste.rows.map((row) => (
                  <div key={row.kind} className="analysis-waste-row">
                    <span className="analysis-waste-label">{row.label}</span>
                    <span className="analysis-waste-bar">
                      <i style={{ width: `${Math.max(2, Math.round(row.share * 100))}%` }} />
                    </span>
                    <em>{row.count}</em>
                  </div>
                ))}
              </div>
            )}

            {metrics && metrics.rounds.length > 0 && (
              <div className="analysis-rounds">
                {metrics.rounds.slice(-6).map((round) => (
                  <div key={round.roundId} className="analysis-round">
                    <span className={`dot ${round.finished ? 'ok' : 'bad'}`} />
                    <span className="analysis-round-id">{round.roundId.slice(-8)}</span>
                    <span>{round.steps} {t('studio.stepCount')}</span>
                    <span>{round.calls > 0 ? `${Math.round(round.okRate * 100)}%` : '—'}</span>
                    <span>{round.finished ? t('studio.turnFinished') : round.reason ?? 'unknown'}</span>
                    <span className="analysis-round-files">
                      {round.files.length} {t('studio.analysisFiles')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      <section className="inspector-block">
        <div className="inspector-head">
          <span>{t('studio.analysisFindings')}</span>
          <span>{findings.length}</span>
        </div>
        {findings.length === 0 && <p className="context-path">{t('studio.analysisNoFindings')}</p>}
        <div className="analysis-findings">
          {findings.map((finding) => (
            <div key={finding.title} className={`analysis-finding ${finding.severity}`}>
              <div className="analysis-finding-head">
                <Icon name={finding.severity === 'high' ? 'x' : 'check'} />
                <strong>{finding.title}</strong>
              </div>
              <small>{finding.evidence}</small>
              <p>{finding.action}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
