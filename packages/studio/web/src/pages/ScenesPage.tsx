import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PageHeader, PageTabs } from '../components/PageHeader';
import { Icon } from '../components/Sprite';
import { SceneTilemap } from '../components/SceneTilemap';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';
import type { SceneReview } from '../api/types';

const VERDICTS: Array<SceneReview['verdict']> = ['good', 'acceptable', 'bad'];

/**
 * 场景页：列表 → 预览 → 评审。
 * 评审写回 trace，人工判断和闸门指标一起构成训练标签。
 */
export function ScenesPage() {
  const { t } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [prompt, setPrompt] = useState('');
  // 套件决定地形配色和"能用哪些 prefab"——也就决定这块地是村落还是演武场。
  // auto = 按描述挑关键词，挑不到用默认。
  const [kitId, setKitId] = useState('auto');
  // 骨架：只对演武场生效。换 seed 是抖动，换骨架是结构——后者得能直接选。
  const [preset, setPreset] = useState<'auto' | 'center' | 'twin' | 'ring' | 'grid' | 'highstreet'>('auto');
  const [selectedId, setSelectedId] = useState<string>();
  // 引擎场景（工程自己的 .tscn）和求解器场景是两种东西：选中哪个决定画哪种
  const [enginePath, setEnginePath] = useState<string>();
  const [building, setBuilding] = useState(false);
  const [notes, setNotes] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<{
    dir: string;
    files: number;
    handoff?: Array<{ id: string; label: string; pass: boolean; detail: string }>;
  }>();

  // 需求是场景的一个维度：从工作台点过来时带 ?request=<id>，只看这条需求产出的场景
  const [params, setParams] = useSearchParams();
  const requestId = params.get('request') ?? '';
  const requests = useQuery({ queryKey: ['studio', 'requests'], queryFn: api.requests });
  const activeRequest = requestId
    ? requests.data?.requests.find((item) => item.id === requestId)
    : undefined;

  const scenes = useQuery({ queryKey: ['studio', 'scenes'], queryFn: api.scenes });
  const kits = useQuery({ queryKey: ['studio', 'scene-kits'], queryFn: api.sceneKits });
  const scene = useQuery({
    queryKey: ['studio', 'scene', selectedId],
    queryFn: () => api.scene(selectedId as string),
    enabled: Boolean(selectedId),
  });
  const engineGrid = useQuery({
    queryKey: ['studio', 'engine-scene', enginePath],
    queryFn: () => api.engineScene(enginePath as string),
    enabled: Boolean(enginePath),
  });

  const allItems = scenes.data?.scenes ?? [];
  // 工程自己的 .tscn：用 request run 做出来的游戏只有这一类，别让页面看起来是空的
  const engineScenes = scenes.data?.engineScenes ?? [];
  const items = activeRequest
    ? allItems.filter((item) => activeRequest.scenes.some((ref) => ref.sceneId === item.id))
    : allItems;
  const active = scene.data?.scene;

  // 打开页面先选中最新一个，省得每次都点一下（引擎场景已选中时不要抢）
  useEffect(() => {
    if (!selectedId && !enginePath && items.length > 0) {
      setSelectedId(items[0].id);
      setNotes(items[0].review?.notes ?? '');
    }
  }, [items, selectedId, enginePath]);

  async function build() {
    if (!prompt.trim()) {
      toast.push(t('scenes.promptRequired'), 'error');
      return;
    }
    setBuilding(true);
    try {
      const result = await api.buildScene({
        prompt: prompt.trim(),
        kitId: kitId === 'auto' ? undefined : kitId,
        preset: preset === 'auto' ? undefined : preset,
        requestId: activeRequest?.id,
      });
      await queryClient.invalidateQueries({ queryKey: ['studio', 'scenes'] });
      setSelectedId(result.scene.id);
      toast.push(
        result.finished ? t('scenes.built') : t('scenes.builtWithIssues', { issues: result.failure ?? '' }),
        result.finished ? 'info' : 'error',
      );
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBuilding(false);
    }
  }

  async function exportProject() {
    if (!active) return;
    setExporting(true);
    try {
      const result = await api.exportScene(active.id, 'godot');
      setExported({ dir: result.dir, files: result.files, handoff: result.handoff });
      toast.push(t('scenes.exported'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setExporting(false);
    }
  }

  async function review(verdict: SceneReview['verdict']) {
    if (!active) return;
    try {
      await api.reviewScene(active.id, { verdict, notes: notes.trim() || undefined });
      await queryClient.invalidateQueries({ queryKey: ['studio', 'scenes'] });
      await queryClient.invalidateQueries({ queryKey: ['studio', 'scene', active.id] });
      toast.push(t('scenes.reviewed'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  const actions = (
    <div className="scene-build">
      <select
        className="scene-kit"
        value={kitId}
        aria-label={t('scenes.kit')}
        title={t('scenes.kitHint')}
        onChange={(event) => setKitId(event.target.value)}
      >
        <option value="auto">{t('scenes.kitAuto')}</option>
        {(kits.data?.kits ?? []).map((kit) => (
          <option key={kit.id} value={kit.id}>
            {kit.name} · {kit.prefabs}
          </option>
        ))}
      </select>
      <select
        className="scene-kit"
        value={preset}
        aria-label={t('scenes.preset')}
        title={t('scenes.presetHint')}
        onChange={(event) => setPreset(event.target.value as 'auto' | 'center' | 'twin' | 'ring' | 'grid' | 'highstreet')}
      >
        <option value="auto">{t('scenes.presetAuto')}</option>
        <optgroup label={t('scenes.presetArenaGroup')}>
          <option value="center">{t('scenes.presetCenter')}</option>
          <option value="twin">{t('scenes.presetTwin')}</option>
          <option value="ring">{t('scenes.presetRing')}</option>
        </optgroup>
        <optgroup label={t('scenes.presetTownGroup')}>
          <option value="grid">{t('scenes.presetGrid')}</option>
          <option value="highstreet">{t('scenes.presetHighstreet')}</option>
        </optgroup>
      </select>
      <input
        value={prompt}
        placeholder={t('scenes.promptPlaceholder')}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void build();
        }}
      />
      <button className="button primary" type="button" disabled={building} onClick={() => void build()}>
        {building ? t('scenes.building') : t('scenes.build')}
      </button>
    </div>
  );

  return (
    <>
      <PageHeader
        title={t('studio.scenes')}
        meta={activeRequest ? (
          <span className="scene-filter">
            {t('studio.filterByRequest')} · {activeRequest.title}
            <button
              className="scene-filter-clear"
              type="button"
              onClick={() => {
                const next = new URLSearchParams(params);
                next.delete('request');
                setParams(next);
              }}
            >
              ×
            </button>
          </span>
        ) : undefined}
        actions={actions}
        tabs={(
          <PageTabs
            items={[
              { to: '/scenes', label: t('studio.scenes'), end: true },
              { to: '/scenes/insights', label: t('insights.title') },
            ]}
          />
        )}
      />
      <main className="scenes-layout">
        <aside className="scenes-list" aria-label={t('studio.scenes')}>
          {items.length === 0 && engineScenes.length === 0 && (
            <div className="studio-agent-empty">{t('scenes.empty')}</div>
          )}
          {engineScenes.length > 0 && (
            <div className="engine-scenes">
              <span className="context-path">{t('scenes.engineScenes')}</span>
              {engineScenes.map((item) => (
                <button
                  type="button"
                  key={item.path}
                  className={`engine-scene-row ${item.path === enginePath ? 'active' : ''}`}
                  title={item.path}
                  onClick={() => {
                    setEnginePath(item.path);
                    setSelectedId(undefined);
                  }}
                >
                  <Icon name="layers" />
                  <span className="engine-scene-name">{item.name}</span>
                  {item.tilemap ? (
                    <small>
                      {item.tilemap.width}×{item.tilemap.height}
                    </small>
                  ) : (
                    <small className="warn">·</small>
                  )}
                </button>
              ))}
              <p className="context-path">{t('scenes.engineScenesHint')}</p>
            </div>
          )}
          {items.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`scene-item ${item.id === selectedId ? 'active' : ''}`}
              onClick={() => {
                setSelectedId(item.id);
                setEnginePath(undefined);
                setNotes(item.review?.notes ?? '');
              }}
            >
              <span className={`dot ${item.pass ? 'ok' : 'bad'}`} />
              <span className="scene-item-name">{item.name}</span>
              <small>{item.buildings}</small>
              {item.review && <em className={`verdict ${item.review.verdict}`}>{t(`scenes.${item.review.verdict}`)}</em>}
            </button>
          ))}
        </aside>

        <section className="scenes-canvas" aria-label={t('scenes.preview')}>
          {enginePath ? (
            engineGrid.data ? (
              <SceneTilemap
                grid={engineGrid.data.tilemap}
                overlay={engineGrid.data.overlay}
                atlasUrl={engineGrid.data.atlasUrl}
              />
            ) : (
              <div className="studio-agent-empty">
                {engineGrid.isError ? t('scenes.engineNoGrid') : t('common.loading')}
              </div>
            )
          ) : active ? (
            <div
              className="scene-svg"
              // SVG 由服务端根据布局数据生成，只含数字与调色板颜色
              dangerouslySetInnerHTML={{ __html: active.svg }}
            />
          ) : (
            <div className="studio-agent-empty">
              {engineScenes.length > 0 ? (
                <>
                  <strong>{t('scenes.engineOnlyTitle')}</strong>
                  <span>{t('scenes.engineOnlyHint', { count: engineScenes.length })}</span>
                </>
              ) : (
                t('scenes.selectHint')
              )}
            </div>
          )}
        </section>

        <aside className="scenes-inspector" aria-label={t('scenes.inspector')}>
          {enginePath ? (
            <>
              <div className="studio-gate-head">
                <div className="eyebrow">{t('scenes.engineGrid')}</div>
                <div className="studio-score">
                  <span className="studio-gate-word ok">{t('common.pass')}</span>
                </div>
              </div>
              <dl className="inspector-list">
                <div>
                  <dt>path</dt>
                  <dd>{enginePath}</dd>
                </div>
                {engineGrid.data && (
                  <>
                    <div>
                      <dt>{t('scenes.engineGrid')}</dt>
                      <dd>
                        {t('scenes.engineCells', {
                          w: engineGrid.data.tilemap.width,
                          h: engineGrid.data.tilemap.height,
                          tiles: engineGrid.data.tilemap.tiles,
                        })}
                      </dd>
                    </div>
                    <div>
                      <dt>tileSize</dt>
                      <dd>{engineGrid.data.tilemap.tileSize}</dd>
                    </div>
                    <div>
                      <dt>atlas</dt>
                      <dd>{engineGrid.data.tilemap.atlas}</dd>
                    </div>
                    {Object.entries(engineGrid.data.tilemap.counts ?? {}).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </>
                )}
              </dl>
              <p className="context-path">{t('scenes.engineScenesHint')}</p>
            </>
          ) : active ? (
            <>
              <div className="studio-gate-head">
                <div className="eyebrow">{t('scenes.gates')}</div>
                <div className="studio-score">
                  <span className={`studio-gate-word ${active.validation.pass ? 'ok' : 'bad'}`}>
                    {active.validation.pass ? t('common.pass') : t('common.fail')}
                  </span>
                  <span>
                    {active.validation.issues.length} {t('scenes.issues')}
                  </span>
                </div>
              </div>

              <dl className="inspector-list">
                <div>
                  <dt>{t('scenes.name')}</dt>
                  <dd>{active.name}</dd>
                </div>
                <div>
                  <dt>{t('scenes.buildings')}</dt>
                  <dd>{active.layout.buildings.length}</dd>
                </div>
                <div>
                  <dt>{t('scenes.attempts')}</dt>
                  <dd>{active.attempts}</dd>
                </div>
                {Object.entries(active.validation.metrics).map(([key, value]) => (
                  <div key={key}>
                    <dt>{key}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>

              {active.validation.issues.length > 0 && (
                <>
                  <div className="eyebrow">{t('scenes.issues')}</div>
                  <ul className="context-list">
                    {active.validation.issues.map((issue) => (
                      <li key={issue.code}>
                        <span className="accent">{issue.code}</span> {issue.detail}
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {(active.spec.unmet?.length ?? 0) > 0 && (
                <>
                  <div className="eyebrow">{t('scenes.unmet')}</div>
                  <ul className="context-list scene-unmet">
                    {(active.spec.unmet ?? []).map((item) => (
                      <li key={item}>
                        <span className="warn">!</span> {item}
                      </li>
                    ))}
                  </ul>
                  <p className="context-path">{t('scenes.unmetHint')}</p>
                </>
              )}

              <div className="eyebrow">{t('scenes.review')}</div>
              <textarea
                className="scene-notes"
                rows={2}
                value={notes}
                placeholder={t('scenes.notesPlaceholder')}
                onChange={(event) => setNotes(event.target.value)}
              />
              <div className="scene-verdicts">
                {VERDICTS.map((verdict) => (
                  <button
                    key={verdict}
                    type="button"
                    className={`button ${active.review?.verdict === verdict ? 'primary' : 'secondary'}`}
                    onClick={() => void review(verdict)}
                  >
                    {t(`scenes.${verdict}`)}
                  </button>
                ))}
              </div>
              {active.review && (
                <p className="context-path">
                  {t('scenes.reviewedAt')} {new Date(active.review.at).toLocaleString()}
                </p>
              )}
              <div className="eyebrow">{t('scenes.exportTitle')}</div>
              <button
                className="button primary"
                type="button"
                disabled={exporting}
                onClick={() => void exportProject()}
              >
                <Icon name="layers" /> {exporting ? t('scenes.exporting') : t('scenes.exportGodot')}
              </button>
              {exported && (
                <>
                  <p className="context-path">
                    {t('scenes.exportedTo')} {exported.dir} ({exported.files} {t('scenes.exportFiles')})
                  </p>
                  {exported.handoff && exported.handoff.length > 0 && (
                    <div className="handoff-checks">
                      <div className="eyebrow">
                        {t('scenes.handoff')} · {exported.handoff.filter((check) => check.pass).length}/{exported.handoff.length}
                      </div>
                      <ul className="context-list">
                        {exported.handoff.map((check) => (
                          <li key={check.id}>
                            <span className={check.pass ? 'accent' : 'warn'}>{check.pass ? '✓' : '!'}</span>{' '}
                            {check.label}
                            <em className="handoff-detail">{check.detail}</em>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
              <p className="context-path">
                <Icon name="doc" /> trace {active.traceId}
              </p>
            </>
          ) : (
            <div className="studio-agent-empty">
              {engineScenes.length > 0 ? t('scenes.engineOnlyRight') : t('scenes.selectHint')}
            </div>
          )}
        </aside>
      </main>
    </>
  );
}
