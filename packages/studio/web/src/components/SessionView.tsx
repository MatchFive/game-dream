import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import type { SessionEntry, SessionTranscript } from '../api/types';

/**
 * 一轮执行的完整过程。
 *
 * 之前前端只给统计（"read_file ×32、list_files ×10、失败工具 …"）——
 * 统计能说明"跑了 24 步"，说明不了"24 步全在读同一批文件、一个字都没改"。
 * 这里按发生顺序摊开：谁说了什么、调了什么工具、参数是什么、结果是什么。
 */
export function SessionView({ data, footer }: { data?: SessionTranscript; footer?: ReactNode }) {
  const { t } = useI18n();
  /** 点开的输出；只允许开一个，否则下面会顶得很长 */
  const [openIndex, setOpenIndex] = useState<number>();

  const turn = data?.turn;
  const entries = data?.entries ?? [];
  const listRef = useRef<HTMLDivElement>(null);
  /** 失败次数单独标出来：它是"报错就停"和"正常做完"的分界 */
  const failures = entries.filter((entry) => entry.kind === 'tool' && entry.ok === false).length;

  // 跟到最新一步：24 步的流水不滚的话，打开看到的是开头，得手动拖到底
  useEffect(() => {
    const element = listRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [entries.length]);

  const reason = useMemo(() => {
    if (!turn) return undefined;
    if (turn.finished) return { text: t('studio.turnFinished'), tone: 'ok' as const };
    if (turn.reason === 'max-steps') return { text: t('studio.turnMaxSteps'), tone: 'warn' as const };
    if (turn.reason === 'stalled') return { text: t('studio.turnStalled'), tone: 'warn' as const };
    if (turn.reason === 'no-write') return { text: t('studio.turnNoWrite'), tone: 'warn' as const };
    if (turn.reason === 'budget') return { text: t('studio.turnBudget'), tone: 'warn' as const };
    return { text: t('studio.turnStopped'), tone: 'warn' as const };
  }, [turn, t]);

  if (entries.length === 0) {
    // 空轮次也可能有总结（比如一上来就收工），别直接吞掉
    return (
      <div className="session-view" ref={listRef}>
        <p className="session-empty">{t('studio.sessionEmpty')}</p>
        {footer}
      </div>
    );
  }

  return (
    <div className="session-view" ref={listRef}>
      {data?.truncated && (
        <p className="session-truncated">{t('studio.sessionTruncated')}</p>
      )}
      {turn && (
        <div className="session-turn">
          <span className={`session-turn-dot ${reason?.tone === 'ok' ? 'ok' : 'warn'}`} />
          <span>
            {turn.steps} {t('studio.stepCount')}
          </span>
          {failures > 0 && (
            <span className="session-turn-fail">
              {failures} {t('studio.sessionFailures')}
            </span>
          )}
          {reason && <span className={`session-turn-reason is-${reason.tone}`}>{reason.text}</span>}
        </div>
      )}
      <ol className="session-list">
        {entries.map((entry, index) => {
          if (entry.kind === 'user') {
            return (
              <li key={index} className="session-row session-row-user">
                <span className="session-tag">{t('studio.sessionYou')}</span>
                <p>{entry.text}</p>
              </li>
            );
          }
          if (entry.kind === 'assistant') {
            return (
              <li key={index} className="session-row session-row-assistant">
                <p>{entry.text}</p>
              </li>
            );
          }
          if (entry.kind === 'notice') {
            return (
              <li key={index} className="session-row session-row-notice">
                <span>{entry.text}</span>
              </li>
            );
          }
          const failed = entry.ok === false;
          const open = openIndex === index;
          return (
            <li key={index} className="session-row session-row-tool">
              <button
                type="button"
                className={`session-tool ${failed ? 'is-fail' : ''} ${open ? 'is-open' : ''}`}
                onClick={() => setOpenIndex(open ? undefined : index)}
                // 没有输出就没必要展开
                disabled={!entry.text}
              >
                <span className="session-tool-dot" />
                <span className="session-tool-name">{entry.tool}</span>
                {entry.detail && <span className="session-tool-detail">{entry.detail}</span>}
                {/* 写操作改了多少行：一行 `+18 −4` 比"wrote 3200 bytes"有用得多 */}
                {(entry.added !== undefined || entry.removed !== undefined) && (
                  <span className="session-diff" aria-label={t('studio.linesChanged')}>
                    {entry.added ? <span className="add">+{entry.added}</span> : null}
                    {entry.removed ? <span className="del">−{entry.removed}</span> : null}
                  </span>
                )}
              </button>
              {open && entry.text && <pre className="session-output">{entry.text}</pre>}
            </li>
          );
        })}
      </ol>
      {footer}
    </div>
  );
}

export type { SessionEntry };
