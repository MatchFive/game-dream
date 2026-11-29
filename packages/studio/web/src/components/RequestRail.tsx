import { useState } from 'react';
import type { ActivityPlanItem, AgentSnapshots, RequestSummary } from '../api/types';
import { useI18n } from '../i18n';
import { AgentPanel } from './AgentPanel';
import { Icon } from './Sprite';

interface RequestRailProps {
  requests: RequestSummary[];
  activeId?: string;
  /** 当前需求的计划（只有当前这条有：plan.json 是项目级的） */
  plan?: ActivityPlanItem[];
  agent?: AgentSnapshots;
  connected?: boolean;
  onSelect: (id: string) => void;
  onCreate: (prompt: string) => Promise<unknown>;
  onChanged?: () => void;
}

/**
 * 左栏：需求列表。
 *
 * 以前这里挂的是批次面板（一次 develop 出多个候选、挑一个应用），而实际工作流是
 * 「一条需求 → 一次执行」，那个面板只能提个目标然后什么都不显示。换成需求列表后，
 * 左栏回答"做到哪了"，中间回答"长什么样"，右边回答"凭什么说它成了"。
 *
 * develop 的批次能力没删，收在底部的「高级」里，需要候选/回滚时才展开。
 */
export function RequestRail({
  requests,
  activeId,
  plan,
  agent,
  connected,
  onSelect,
  onCreate,
  onChanged,
}: RequestRailProps) {
  const { t } = useI18n();
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  // 高级（批次面板）只在展开时挂载：它会订阅 SSE，常驻着没有必要
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const done = plan?.filter((item) => item.status === 'done').length ?? 0;
  const total = plan?.length ?? 0;

  async function submit(): Promise<void> {
    const prompt = draft.trim();
    if (!prompt || saving) return;
    setSaving(true);
    try {
      await onCreate(prompt);
      setDraft('');
      setComposing(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside className="mission-col mission-col-rail" aria-label={t('studio.requests')}>
      <div className="rail-head">
        <span className="rail-title-label">
          {t('studio.requests')}
          <small>{requests.length}</small>
        </span>
        <button
          className="rail-new"
          type="button"
          onClick={() => setComposing((value) => !value)}
          aria-label={t('studio.newRequest')}
          title={t('studio.newRequest')}
        >
          <Icon name="plus" />
        </button>
      </div>

      {composing ? (
        <form
          className="rail-compose"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <textarea
            autoFocus
            rows={3}
            value={draft}
            placeholder={t('studio.requestPromptPlaceholder')}
            aria-label={t('studio.newRequest')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <div className="rail-compose-actions">
            <button className="button primary" type="submit" disabled={!draft.trim() || saving}>
              {saving ? t('settings.creating') : t('settings.create')}
            </button>
            <button
              className="button secondary"
              type="button"
              onClick={() => {
                setComposing(false);
                setDraft('');
              }}
            >
              {t('studio.cancel')}
            </button>
          </div>
        </form>
      ) : null}

      <ul className="rail-list">
        {requests.map((item) => {
          const active = item.id === activeId;
          const meta = active && total > 0
            ? `${done}/${total}`
            : `${item.stats.passed}/${item.stats.scenes}`;
          return (
            <li key={item.id}>
              <button
                type="button"
                className={`rail-item ${active ? 'is-active' : ''}`}
                aria-current={active ? 'true' : undefined}
                title={item.prompt}
                onClick={() => onSelect(item.id)}
              >
                <span className={`request-dot ${item.status}`} />
                <span className="rail-item-title">{item.title}</span>
                <span className="rail-item-meta">{meta}</span>
              </button>
              {active && plan && plan.length > 0 ? (
                <ul className="rail-plan">
                  {plan.slice(0, 4).map((step) => (
                    <li key={step.title} className={`plan-${step.status}`}>
                      <span className="plan-dot" />
                      <span className="plan-title">{step.title}</span>
                    </li>
                  ))}
                  {plan.length > 4 ? (
                    <li className="rail-plan-more">+{plan.length - 4}</li>
                  ) : null}
                </ul>
              ) : null}
            </li>
          );
        })}
        {requests.length === 0 ? <li className="rail-empty">{t('studio.requestNone')}</li> : null}
      </ul>

      <div className="rail-foot">
        <span className="context-path">{t('studio.railHint')}</span>
        <details
          className="rail-advanced"
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary>{t('studio.railAdvanced')}</summary>
          {advancedOpen ? (
            <div className="rail-advanced-body">
              <AgentPanel
                snapshot={agent}
                connected={Boolean(connected)}
                onChanged={() => onChanged?.()}
              />
            </div>
          ) : null}
        </details>
      </div>
    </aside>
  );
}
