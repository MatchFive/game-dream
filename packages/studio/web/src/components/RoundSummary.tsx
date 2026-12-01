import { useMemo, useState } from 'react';
import type { SessionEntry, SessionFinish, SessionTurn } from '../api/types';
import { useI18n } from '../i18n';

/**
 * 一轮做完之后的总结。
 *
 * 数据全部来自这一轮本身，不再问模型一遍：`finish` 的参数里 agent 已经写了
 * 一段总结和逐条验收证据；没跑到 finish 的轮次，就用工具记录里的事实拼一份
 * （改了哪些文件、增删多少行、失败几次、为什么停）。
 *
 * 为什么要它：跑完之后人最想知道的是"这轮到底动了什么、我该不该信它"。
 * 以前只有一串工具调用，得自己翻几十行才知道改了三个文件。
 */
interface RoundSummaryProps {
  finish?: SessionFinish;
  entries: SessionEntry[];
  /**
   * 服务端按整份会话算出来的改动清单。
   *
   * entries 只回最近 200 条：一轮 2300 条事件时，靠它统计会漏掉前面的写入
   * （现场：实改 8 个文件，卡片上写着"改动 1 个文件"，人以为它什么都没做）。
   */
  changes?: Array<{ path: string; added: number; removed: number }>;
  turn?: SessionTurn;
  /** 这一轮的开始时间（轮次 meta），用来显示耗时 */
  startedAt?: string;
}

interface FileChange {
  path: string;
  added: number;
  removed: number;
}

/**
 * 模型写的总结带 markdown 标记（`**加粗**`、反引号、`##`），
 * 这里是纯文本卡片，留着标记只会让人看到一堆星号。
 */
function plainText(text?: string): string {
  if (!text) return '';
  return text
    .replace(/^#{1,4}\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

export function RoundSummary({ finish, entries, changes, turn, startedAt }: RoundSummaryProps) {
  const { t } = useI18n();
  const [openEvidence, setOpenEvidence] = useState<number>();
  const [expanded, setExpanded] = useState(false);

  /** 把 write_file / edit_file 按文件汇总：同一个文件改五次，只报一行 */
  const files = useMemo<FileChange[]>(() => {
    // 服务端给的是全量统计，优先用它；entries 只在没有 changes 时兜底（老会话）
    if (changes && changes.length > 0) {
      return [...changes]
        .map((change) => ({ path: change.path, added: change.added, removed: change.removed }))
        .sort((left, right) => right.added + right.removed - (left.added + left.removed));
    }
    const byPath = new Map<string, FileChange>();
    for (const entry of entries) {
      if (entry.kind !== 'tool' || !entry.detail) continue;
      if (entry.tool !== 'write_file' && entry.tool !== 'edit_file') continue;
      if (entry.added === undefined && entry.removed === undefined) continue;
      const current = byPath.get(entry.detail) ?? { path: entry.detail, added: 0, removed: 0 };
      current.added += entry.added ?? 0;
      current.removed += entry.removed ?? 0;
      byPath.set(entry.detail, current);
    }
    return [...byPath.values()].sort((left, right) => right.added + right.removed - (left.added + left.removed));
  }, [entries, changes]);

  const failures = entries.filter((entry) => entry.kind === 'tool' && entry.ok === false).length;
  const summaryText = plainText(finish?.summary);
  // 总结常常有五六段：默认收起成 6 行，想细看再展开——不然"改动文件"被顶到很远
  const clampable = summaryText.length > 240;
  const acceptance = finish?.acceptance ?? [];
  const steps = turn?.steps;
  const hasAnything = Boolean(finish?.summary) || acceptance.length > 0 || files.length > 0;
  if (!hasAnything) return null;

  const elapsed = (() => {
    if (!startedAt) return undefined;
    const at = Date.parse(startedAt);
    if (Number.isNaN(at)) return undefined;
    // 只给"哪一天开始"级别的时间：精确到秒对复盘没意义，反而像在报账
    return new Date(at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  })();

  return (
    <section className="round-summary" aria-label={t('studio.roundSummary')}>
      <header className="round-summary-head">
        <strong>{t('studio.roundSummary')}</strong>
        <span>
          {[elapsed, steps !== undefined ? `${steps} ${t('studio.stepCount')}` : undefined, failures > 0 ? `${failures} ${t('studio.sessionFailures')}` : undefined]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </header>

      {summaryText ? (
        <>
          <p className={`round-summary-text ${clampable && !expanded ? 'is-clamped' : ''}`}>{summaryText}</p>
          {clampable && (
            <button
              className="round-summary-toggle"
              type="button"
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? t('studio.roundCollapse') : t('studio.roundExpand')}
            </button>
          )}
        </>
      ) : (
        <p className="round-summary-text is-muted">{t('studio.roundSummaryNoFinish')}</p>
      )}

      {acceptance.length > 0 && (
        <div className="round-summary-block">
          <div className="round-summary-label">
            {t('studio.roundAcceptance')} {acceptance.length}
          </div>
          <ul className="round-acceptance">
            {acceptance.map((entry, index) => (
              <li key={`${entry.item}-${index}`}>
                <button
                  type="button"
                  className={`round-acceptance-item ${openEvidence === index ? 'is-open' : ''}`}
                  onClick={() => setOpenEvidence(openEvidence === index ? undefined : index)}
                  disabled={!entry.evidence}
                  title={entry.evidence ? t('studio.roundEvidenceHint') : undefined}
                >
                  <span className="round-acceptance-dot" />
                  <span>{entry.item}</span>
                </button>
                {openEvidence === index && entry.evidence && (
                  <p className="round-acceptance-evidence">{entry.evidence}</p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {files.length > 0 && (
        <div className="round-summary-block">
          <div className="round-summary-label">
            {t('studio.roundFiles', { count: files.length })}
            <span className="round-summary-total">
              +{files.reduce((sum, file) => sum + file.added, 0)} −{files.reduce((sum, file) => sum + file.removed, 0)}
            </span>
          </div>
          <ul className="round-files">
            {files.slice(0, 6).map((file) => (
              <li key={file.path}>
                <span className="round-file-path" title={file.path}>
                  {file.path}
                </span>
                <span className="round-file-stat">
                  {file.added ? <span className="add">+{file.added}</span> : null}
                  {file.removed ? <span className="del">−{file.removed}</span> : null}
                </span>
              </li>
            ))}
            {files.length > 6 && (
              <li className="round-file-more">{t('studio.roundMoreFiles', { count: files.length - 6 })}</li>
            )}
          </ul>
        </div>
      )}
    </section>
  );
}
