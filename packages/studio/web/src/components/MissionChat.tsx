import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ActivityPlanItem,
  AgentSnapshots,
  RequestSummary,
  SessionRound,
  SessionTranscript,
} from '../api/types';
import { useI18n } from '../i18n';
import { boundaryHint, looksLikeRefactor } from '../lib/refactor-hint';
import { RequestRail } from './RequestRail';
import { RoundSummary } from './RoundSummary';
import { SessionView } from './SessionView';
import { Icon } from './Sprite';

/** 待批请求的一行说明：mcp 的关键信息在 server.name 里，不是一坨 JSON */
function approvalSummary(approval: { tool: string; args: Record<string, unknown> }): string {
  const { tool, args } = approval;
  if (tool === 'mcp') {
    const server = String(args.server ?? '');
    const name = String(args.name ?? '');
    const inner = JSON.stringify(args.arguments ?? {});
    return `mcp · ${server}.${name} ${inner.slice(0, 140)}`;
  }
  return `${tool} ${JSON.stringify(args).slice(0, 160)}`;
}

export interface RequestEditForm {
  title: string;
  prompt: string;
  acceptance: string;
  constraints: string;
}

/**
 * 正在发生的执行状态。
 *
 * 以前页面只有一个布尔 `running`：于是"在等模型返回"、"在等人批准"、"进程已经死了"
 * 三种情况长得一模一样——用户只能对着静止的会话猜。这里把它拆成：状态 + 最后一次
 * 活动时间 + 待批的请求。
 */
export interface LiveState {
  status: 'queued' | 'running' | 'awaiting-approval';
  startedAt?: string;
  /** 最近一个 agent 事件的时间：用它算"多久没动静了" */
  lastEventAt?: string;
  lastTool?: string;
  approval?: { id: string; tool: string; args: Record<string, unknown>; createdAt: string };
}

interface MissionChatProps {
  request?: RequestSummary;
  requests: RequestSummary[];
  plan?: ActivityPlanItem[];
  agent?: AgentSnapshots;
  connected: boolean;
  session?: SessionTranscript;
  /** 这条需求的执行轮次（新的在前） */
  rounds: SessionRound[];
  /** 正在看哪一轮；不给就是最新一轮 */
  roundId?: string;
  onRound: (roundId?: string) => void;
  /** 设置里配的模型名，只显示（改模型在设置页，不做假下拉） */
  model: string;
  /** 正在提交发送 */
  busy: boolean;
  /** 上一轮还在跑（此时发送键变停止） */
  running: boolean;
  live?: LiveState;
  /** 上一轮怎么结束的（没有 live 时才有意义） */
  outcome?: {
    status: string;
    error?: string;
    steps?: number;
    /** finished / auto-finished / max-steps …（来自这一轮的结束原因） */
    reason?: string;
    denied: string[];
    /**
     * 被取消那一轮的复查结果：取消不是撤销，项目可能停在半个函数里。
     * 这句话不能说成"已停止"就完了——用户会接着在坏项目上发下一句。
     */
    interrupted?: {
      status: 'pass' | 'fail' | 'none' | 'unknown';
      message: string;
      checked: string[];
    };
  };
  onRetry: () => void;
  onApprove: (allowed: boolean) => void;
  onSend: (text: string) => void;
  onStop: () => void;
  onSelectRequest: (id: string) => void;
  onCreateRequest: (prompt: string) => Promise<unknown>;
  onSaveRequest: (form: RequestEditForm) => Promise<void>;
  onMark: (status: 'done' | 'rejected') => void;
  onChanged: () => void;
}

/**
 * 左栏：这一轮对话发生了什么。
 *
 * 之前左栏是"需求列表 + 新建表单 + 原始事件"，一屏四件事，谁都没说清楚。
 * 现在只有一件事：对话。需求换到抽屉里（☰），输入框贴在底部——
 * 它属于对话，不属于"新建需求"。发一句话就是接着聊，不是又开一个需求。
 */
export function MissionChat({
  request,
  requests,
  plan,
  agent,
  connected,
  session,
  rounds,
  roundId,
  onRound,
  model,
  busy,
  running,
  live,
  outcome,
  onRetry,
  onApprove,
  onSend,
  onStop,
  onSelectRequest,
  onCreateRequest,
  onSaveRequest,
  onMark,
  onChanged,
}: MissionChatProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  /**
   * 重构类需求的粒度提醒。
   *
   * 实测：一次搬 8 个函数两轮都没写成（0 写入），一次搬 1 个函数 + 写明依赖边界
   * 三轮都 `finished`。这条提示不阻断发送，只是把「该说清什么」摆出来。
   */
  const needsBoundary = useMemo(() => looksLikeRefactor(draft), [draft]);
  const [listOpen, setListOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<RequestEditForm>({ title: '', prompt: '', acceptance: '', constraints: '' });
  const [saving, setSaving] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  /**
   * 秒表：只要还在跑，每秒重渲染一次。
   *
   * "已经过去多久"是判断卡住与否的唯一外部依据——没有它，界面只能停在
   * 最后一行工具调用上，人只能猜。
   */
  const [now, setNow] = useState(() => Date.now());
  // 依赖用"状态 + 待批 id"而不是整个对象：父组件每次渲染都会新建 live，
  // 用对象当依赖会让秒表每秒重建一次定时器
  const liveKey = live ? `${live.status}:${live.approval?.id ?? ''}` : '';
  useEffect(() => {
    if (!liveKey) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [liveKey]);

  const secondsSince = (iso?: string): number | undefined => {
    if (!iso) return undefined;
    const at = Date.parse(iso);
    if (Number.isNaN(at)) return undefined;
    return Math.max(0, Math.round((now - at) / 1000));
  };
  const humanAge = (seconds?: number): string => {
    if (seconds === undefined) return '—';
    if (seconds < 60) return `${seconds} 秒`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
    return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
  };
  const silent = secondsSince(live?.lastEventAt);
  /** 一分钟没新事件就已经不正常了：一次模型调用通常十几秒 */
  const stalled = live?.status === 'running' && silent !== undefined && silent > 90;

  const done = plan?.filter((item) => item.status === 'done').length ?? 0;
  const total = plan?.length ?? 0;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  const turn = session?.turn;

  // 换需求时把草稿与编辑态一起清掉：留着上一需求的半句话，发出去就是错的目标
  useEffect(() => {
    setDraft('');
    setEditing(false);
  }, [request?.id]);

  /**
   * 头部状态以"实际发生的事"为准，不信存储里的 request.status。
   *
   * 跑完一轮之后没人改状态，`running` 会一直挂在那儿——页头写"进行中"而其实什么都没跑。
   * 这里按 live / 上一轮结果来算：在跑 → 进行中；跑完了 → 待你确认。
   */
  const statusLabel = useMemo(() => {
    if (live) return t('studio.requestStatus.running');
    if (outcome?.status === 'finished') return t('studio.statusAwaitReview');
    if (outcome?.status === 'failed') return t('studio.statusFailed');
    if (!request) return undefined;
    return t(`studio.requestStatus.${request.status}`);
  }, [live, outcome, request, t]);

  function submit(): void {
    const text = draft.trim();
    if (!text || busy || running) return;
    onSend(text);
    setDraft('');
  }

  /**
   * 让输入框跟着内容长高（上限 180px，超过就滚动）。
   *
   * 固定 48px 时，点了「补上边界说明」只看得见第一行，用户会以为没生效；
   * 手写多行需求时同样被截断。写完 draft 后下一帧再量高度才准。
   */
  function autoGrow(): void {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(180, element.scrollHeight)}px`;
  }

  async function saveEdit(): Promise<void> {
    setSaving(true);
    try {
      await onSaveRequest(form);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside className="mission-chat" aria-label={t('studio.sessionTitle')}>
      <header className="chat-head">
        <div className="chat-head-row">
          <button
            className={`icon-btn ${listOpen ? 'is-on' : ''}`}
            type="button"
            title={t('studio.requests')}
            aria-label={t('studio.requests')}
            aria-expanded={listOpen}
            onClick={() => setListOpen((value) => !value)}
          >
            ☰
          </button>
          <span className={`request-dot ${request?.status ?? 'open'}`} />
          <strong className="chat-title" title={request?.prompt ?? ''}>
            {request?.title ?? t('studio.requestNone')}
          </strong>
          {request && (
            <details className="chat-menu">
              <summary aria-label={t('studio.more')} title={t('studio.more')}>
                ⋯
              </summary>
              <div className="chat-menu-body">
                <button
                  type="button"
                  onClick={() => {
                    setForm({
                      title: request.title,
                      prompt: request.prompt,
                      acceptance: request.acceptance.join('\n'),
                      constraints: request.constraints.join('\n'),
                    });
                    setEditing(true);
                  }}
                >
                  {t('studio.editRequest')}
                </button>
                <button type="button" onClick={() => onMark('done')} disabled={request.status === 'done'}>
                  {t('studio.markDone')}
                </button>
                <button
                  type="button"
                  onClick={() => onMark('rejected')}
                  disabled={request.status === 'rejected'}
                >
                  {t('studio.markRejected')}
                </button>
              </div>
            </details>
          )}
        </div>
        <div className="chat-progress">
          <span>{statusLabel ?? '—'}</span>
          <span className="chat-progress-bar" aria-hidden>
            <span className="chat-progress-fill" style={{ width: `${percent}%` }} />
          </span>
          <span>{total > 0 ? `${done}/${total}` : `${request?.stats.passed ?? 0}/${request?.stats.scenes ?? 0}`}</span>
          {turn && (
            <span className="chat-turn">
              {turn.steps} {t('studio.stepCount')}
            </span>
          )}
        </div>
        {/* 多轮之后才需要选择器；一轮的时候多一个下拉只是噪音 */}
        {rounds.length > 1 && (
          <select
            className="chat-round"
            aria-label={t('studio.rounds')}
            value={roundId ?? ''}
            onChange={(event) => onRound(event.target.value || undefined)}
          >
            <option value="">{t('studio.roundLatest')}</option>
            {rounds.map((round, index) => (
              <option key={round.id} value={round.id} title={round.prompt}>
                {t('studio.roundN', { n: rounds.length - index })}
                {' · '}
                {round.prompt.replace(/\s+/g, ' ').slice(0, 18)}
              </option>
            ))}
          </select>
        )}
      </header>

      {editing && (
        <div className="chat-edit">
          <input
            value={form.title}
            placeholder={t('studio.requestTitle')}
            onChange={(event) => setForm({ ...form, title: event.target.value })}
          />
          <textarea
            rows={3}
            value={form.prompt}
            onChange={(event) => setForm({ ...form, prompt: event.target.value })}
          />
          <textarea
            rows={2}
            value={form.acceptance}
            placeholder={t('studio.acceptanceHint')}
            onChange={(event) => setForm({ ...form, acceptance: event.target.value })}
          />
          <textarea
            rows={2}
            value={form.constraints}
            placeholder={t('studio.constraintsHint')}
            onChange={(event) => setForm({ ...form, constraints: event.target.value })}
          />
          <div className="chat-edit-actions">
            <button className="button primary" type="button" disabled={saving} onClick={() => void saveEdit()}>
              {t('studio.save')}
            </button>
            <button className="button secondary" type="button" onClick={() => setEditing(false)}>
              {t('studio.cancel')}
            </button>
          </div>
        </div>
      )}

      <div className="chat-body">
        <SessionView
          data={session}
          footer={(
            <RoundSummary
              finish={session?.finish}
              entries={session?.entries ?? []}
              changes={session?.changes}
              turn={session?.turn}
              // 轮次列表里挑当前这一轮，用来显示"这一轮什么时候跑的"
              startedAt={
                rounds.find((round) => round.id === roundId)?.startedAt
                ?? (roundId ? undefined : rounds[0]?.startedAt)
              }
            />
          )}
        />
      </div>

      {live && (
        <div className={`chat-live is-${live.status}${stalled ? ' is-stalled' : ''}`}>
          {live.status === 'awaiting-approval' && live.approval ? (
            <>
              <div className="chat-live-head">
                <span className="chat-live-dot" />
                <strong>{t('studio.awaitingApproval')}</strong>
                <span className="chat-live-age">
                  {humanAge(secondsSince(live.approval.createdAt))}
                </span>
              </div>
              <p className="chat-live-arg">{approvalSummary(live.approval)}</p>
              <div className="chat-live-actions">
                <button
                  className="button primary"
                  type="button"
                  onClick={() => onApprove(true)}
                >
                  {t('studio.approve')}
                </button>
                <button className="button secondary" type="button" onClick={() => onApprove(false)}>
                  {t('studio.approveDeny')}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="chat-live-head">
                <span className="chat-live-dot" />
                <strong>{live.status === 'queued' ? t('studio.runQueued') : t('studio.runWorking')}</strong>
                <span className="chat-live-age">
                  {t('studio.lastActivity')} {humanAge(silent)}
                  {live.lastTool ? ` · ${live.lastTool}` : ''}
                </span>
              </div>
              {stalled && <p className="chat-live-note">{t('studio.runStalled', { age: humanAge(silent) })}</p>}
            </>
          )}
        </div>
      )}

      {!live && outcome && (
        <div className={`chat-outcome is-${outcome.status}`}>
          <div className="chat-outcome-head">
            <span className="chat-outcome-dot" />
            <strong>{t(`studio.outcome.${outcome.status}`)}</strong>
            {outcome.steps !== undefined && (
              <span className="chat-live-age">
                {outcome.steps} {t('studio.stepCount')}
              </span>
            )}
          </div>
          {outcome.error && <p className="chat-outcome-msg">{outcome.error}</p>}
          {/* 闸门全绿、模型却没自己收工：这一轮是替它结束的，得说清楚 */}
          {outcome.status === 'finished' && outcome.reason === 'auto-finished' && (
            <p className="chat-outcome-msg">{t('studio.outcomeAutoFinished')}</p>
          )}
          {/* 被中断的一轮必须说清"项目可能停在一半"：只写"已停止"，
              用户会以为只是没做完，接着在可能 parse 不过的项目上发下一句 */}
          {outcome.status === 'canceled' && (
            <p className="chat-outcome-msg">
              {outcome.interrupted
                ? outcome.interrupted.message
                : `${t('studio.outcomeInterrupted')} ${t('studio.outcomeChecking')}`}
            </p>
          )}
          {/* 成功的轮次不提被拒的工具：它已经绕过去了，说了反而像出了问题 */}
          {outcome.status !== 'finished' && outcome.denied.length > 0 && (
            <p className="chat-outcome-note">
              {t('studio.outcomeDenied', { tools: [...new Set(outcome.denied)].join(', ') })}
            </p>
          )}
          {/* 完成的那一轮没什么可重跑的：想再改直接在下边发一句话 */}
          {outcome.status !== 'finished' && (
            <div className="chat-live-actions">
              <button className="button secondary" type="button" disabled={busy} onClick={onRetry}>
                {t('studio.retryRound')}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="chat-composer">
        {needsBoundary && (
          <div className="chat-hint" role="note">
            <Icon name="layers" />
            <span>{t('studio.refactorHint')}</span>
            <button
              type="button"
              className="chat-hint-apply"
              onClick={() => {
                // 追加而不是替换：用户可能已经写了半句，别把它冲掉
                setDraft((current) => `${current.trimEnd()}\n\n${boundaryHint()}`);
                requestAnimationFrame(() => {
                  autoGrow();
                  textareaRef.current?.focus();
                });
              }}
            >
              {t('studio.refactorHintApply')}
            </button>
          </div>
        )}
        <textarea
          ref={textareaRef}
          rows={2}
          value={draft}
          aria-label={t('studio.continuePrompt')}
          placeholder={request ? t('studio.continuePrompt') : t('studio.requestPromptPlaceholder')}
          onChange={(event) => {
            setDraft(event.target.value);
            requestAnimationFrame(autoGrow);
          }}
          onKeyDown={(event) => {
            // Enter 发送、Shift+Enter 换行——对话区的通用手感
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="chat-composer-row">
          <span className="chat-model" title={t('studio.modelHint')}>
            {model || '—'}
          </span>
          {running ? (
            <button className="button secondary chat-stop" type="button" onClick={onStop}>
              {t('studio.stopRun')}
            </button>
          ) : (
            <button
              className="button primary chat-send"
              type="button"
              disabled={!draft.trim() || busy || Boolean(live)}
              onClick={submit}
            >
              {busy ? t('studio.sending') : t('studio.send')}
            </button>
          )}
        </div>
      </div>

      {listOpen && (
        <>
          <div className="chat-drawer-backdrop" role="presentation" onClick={() => setListOpen(false)} />
          <div className="chat-drawer">
            <RequestRail
              requests={requests}
              activeId={request?.id}
              plan={plan}
              agent={agent}
              connected={connected}
              onSelect={(id) => {
                onSelectRequest(id);
                setListOpen(false);
              }}
              onCreate={onCreateRequest}
              onChanged={onChanged}
            />
          </div>
        </>
      )}
    </aside>
  );
}
