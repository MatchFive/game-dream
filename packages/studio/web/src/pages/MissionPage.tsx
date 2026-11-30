import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAgentFeed, useProjectSnapshot } from '../api/hooks';
import { RequestRail } from '../components/RequestRail';
import { SessionView } from '../components/SessionView';
import { gateStatusClass, gateStatusKey } from '../lib/gates';
import { Icon } from '../components/Sprite';
import { useToast } from '../components/Toast';
import { formatDate, useI18n } from '../i18n';
import type { GateSnapshot, RequestSummary, StoredScene } from '../api/types';

/** 舞台在看什么：当前场景，还是上一次构建的截图 */
type StageSource = 'scene' | 'build';

const FACING = ['north', 'east', 'south', 'west'] as const;

function GateRow({ name, gate }: { name: string; gate: GateSnapshot }) {
  const { t } = useI18n();
  return (
    <div className={`inspector-gate ${gateStatusClass(gate.status)}`}>
      <span className="dot" />
      <strong>{name}</strong>
      <span>{t(gateStatusKey(gate.status))}</span>
      <small>{gate.detail ?? ''}</small>
    </div>
  );
}

/** 选中一栋房子时的属性面板：这一栏存在的理由就是"它到底是什么"。 */
function BuildingInspector({
  scene,
  buildingId,
  onClear,
}: {
  scene: StoredScene;
  buildingId: string;
  onClear: () => void;
}) {
  const { t } = useI18n();
  const building = scene.layout.buildings.find((item) => item.id === buildingId);
  if (!building) return null;
  const rows: Array<[string, string]> = [
    [t('studio.prefab'), building.prefab],
    [t('studio.band'), building.band ?? '—'],
    [t('studio.floors'), String(building.floors ?? '—')],
    [
      t('studio.facing'),
      building.facing === undefined ? '—' : t(`studio.facing.${FACING[building.facing] ?? 'north'}`),
    ],
    [t('studio.footprint'), `${building.rect.w}×${building.rect.h}`],
    [t('studio.elevation'), String(building.elevation ?? 0)],
    [t('studio.entrance'), building.entrance ? `${building.entrance.x},${building.entrance.y}` : '—'],
  ];
  return (
    <section className="inspector-block inspector-selected">
      <div className="inspector-head">
        <span>{t('studio.selectedBuilding')}</span>
        <button className="icon-btn" type="button" title={t('studio.clearSelection')} onClick={onClear}>
          <Icon name="x" />
        </button>
      </div>
      <div className="inspector-title">
        <strong>{building.prefab}</strong>
        <small>
          {building.rect.x},{building.rect.y}
        </small>
      </div>
      <dl className="kv-list">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}


/**
 * 按容器的实际尺寸算出"等比放下"的盒子。
 *
 * 场景 SVG 的坐标系就是 layout 的坐标系，所以叠在上面的点选格子按百分比定位；
 * 只要外层盒子和画面一样大，点选就不会偏。用 aspect-ratio + width:100% 做不到
 * "contain"（容器更矮时会被裁掉或拉伸），所以这里实测一次再摆。
 */
function useContainBox(
  ref: React.RefObject<HTMLDivElement | null>,
  ratio: number,
): { width: number; height: number } | undefined {
  const [box, setBox] = useState<{ width: number; height: number }>();
  useEffect(() => {
    const element = ref.current;
    if (!element || !Number.isFinite(ratio) || ratio <= 0) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (!width || !height) return;
      setBox(width / ratio <= height
        ? { width, height: Math.round(width / ratio) }
        : { width: Math.round(height * ratio), height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, ratio]);
  return box;
}

export function MissionPage() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const snapshot = useProjectSnapshot();
  const agent = useAgentFeed();
  const [source, setSource] = useState<StageSource>('scene');
  const [sceneId, setSceneId] = useState<string>();
  const [selectedBuilding, setSelectedBuilding] = useState<string>();
  const [playUrl, setPlayUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ title: '', prompt: '', acceptance: '', constraints: '' });
  const canvasRef = useRef<HTMLDivElement>(null);

  const build = snapshot.data?.build;
  const latest = build?.latestRun;
  const gates = useMemo(() => Object.entries(latest?.gates ?? {}), [latest]);
  const passed = gates.filter(([, gate]) => gate.status === 'pass').length;
  const screenshot = build?.screenshot?.url;

  const requestsQuery = useQuery({ queryKey: ['studio', 'requests'], queryFn: api.requests });
  // 实现情况：计划 / 最近一轮执行 / 源码标记。CLI 跑的也算，所以这里读盘而不是读本进程的批次。
  const settingsQuery = useQuery({
    queryKey: ['studio', 'settings'],
    queryFn: api.settings,
    staleTime: 60_000,
  });
  /**
   * 需求列表默认收起。
   *
   * 常驻一条 344px 的列表，等于把产物挤掉四分之一屏；而它一天里真正被点的次数
   * 可能只有几次。像 Claude Code 的历史会话那样，需要时拉出来。
   */
  const [railOpen, setRailOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('gamedream:rail') === 'open';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem('gamedream:rail', railOpen ? 'open' : 'closed');
    } catch {
      // 隐私模式下 localStorage 会抛，扁平处理
    }
  }, [railOpen]);
  const sidebarWidth = Math.min(720, Math.max(320, settingsQuery.data?.settings.layout?.sidebarWidth ?? 420));

  const sessionQuery = useQuery({
    queryKey: ['studio', 'session'],
    queryFn: api.session,
    // 跑的时候要能跟上，不动就没法看进度
    refetchInterval: 4000,
  });
  /**
   * 中栏看什么：运行记录 / 预览。
   *
   * 默认给运行记录——任务页第一眼看的是"它做到哪了"，
   * 而不是一张还没更新的截图。要核对画面时再切过去。
   */
  const [stageTab, setStageTab] = useState<'run' | 'preview'>('run');
  const activityQuery = useQuery({
    queryKey: ['studio', 'activity'],
    queryFn: api.activity,
    refetchInterval: 4000,
  });
  const activity = activityQuery.data;

  /** 验收标记按前缀分组：GAMEDREAM_ARENA_ART_OK → ARENA_ART */
  const markerGroups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const marker of activity?.markers ?? []) {
      const body = marker.replace(/^GAMEDREAM_/, '');
      // 按第一段分组：两段前缀几乎每条都不同（ARENA_ART_DECOR / ARENA_ART_FAIL…），
      // 那样 91 个标记还是 76 个组，等于没分组
      const prefix = body.split('_')[0] || body;
      const list = map.get(prefix) ?? [];
      list.push(body);
      map.set(prefix, list);
    }
    return [...map.entries()]
      .map(([prefix, items]) => ({ prefix, items }))
      .sort((left, right) => right.items.length - left.items.length);
  }, [activity?.markers]);
  const [openMarker, setOpenMarker] = useState<string>();

  // 产物：游戏自己的一帧截图。没有场景的工程（用 request run 做的）靠它显示"东西是什么样"
  const shotMeta = useQuery({
    queryKey: ['studio', 'shot'],
    queryFn: api.gameShotMeta,
    refetchInterval: 15_000,
  });
  const shotAvailable = Boolean(shotMeta.data?.available);
  const requests = requestsQuery.data?.requests ?? [];
  const [requestId, setRequestId] = useState<string>();
  const activeRequest: RequestSummary | undefined =
    requests.find((item) => item.id === requestId) ?? requests[0];

  const scenesQuery = useQuery({ queryKey: ['studio', 'scenes'], queryFn: api.scenes });
  const allScenes = scenesQuery.data?.scenes ?? [];
  // 选中需求时只看它产出的场景；没选就退回全部
  const scenes = activeRequest
    ? allScenes.filter((item) => activeRequest.scenes.some((ref) => ref.sceneId === item.id))
    : allScenes;
  const activeSceneId = sceneId ?? scenes[0]?.id;
  const sceneQuery = useQuery({
    queryKey: ['studio', 'scene', activeSceneId],
    queryFn: () => api.scene(activeSceneId as string),
    enabled: Boolean(activeSceneId),
  });
  const scene = sceneQuery.data?.scene;
  const showScene = source === 'scene' && Boolean(scene);

  async function captureShot() {
    setBusy(true);
    try {
      const result = await api.captureGameShot();
      if (result.ok) {
        await shotMeta.refetch();
        toast.push(t('studio.shotDone'));
      } else {
        toast.push(result.error ?? t('studio.shotFailed'), 'error');
      }
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function runVerify(visual = false) {
    setBusy(true);
    try {
      await api.verify(visual);
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(t('studio.verificationPassed'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function startPlaytest() {
    try {
      const result = await api.startPlaytest();
      if (result?.url) setPlayUrl(result.url);
      else toast.push(t('studio.playExternal'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function createRequest(prompt: string) {
    const text = prompt.trim();
    if (!text) return;
    try {
      const created = await api.createRequest({ prompt: text });
      setRequestId(created.request.id);
      await queryClient.invalidateQueries({ queryKey: ['studio', 'requests'] });
      toast.push(t('studio.requestCreated'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
      throw error;
    }
  }

  async function runRequest() {
    if (!activeRequest) return;
    setBusy(true);
    try {
      await api.startAgent({ prompt: activeRequest.prompt, requestId: activeRequest.id });
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(t('studio.requestStarted'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function buildFromRequest() {
    if (!activeRequest) return;
    setBusy(true);
    try {
      const result = await api.buildScene({
        prompt: activeRequest.prompt,
        requestId: activeRequest.id,
      });
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      if (result?.scene?.id) {
        setSource('scene');
        setSceneId(result.scene.id);
      }
      toast.push(t('studio.requestSceneBuilt'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function startEditing() {
    if (!activeRequest) return;
    setForm({
      title: activeRequest.title,
      prompt: activeRequest.prompt,
      acceptance: activeRequest.acceptance.join('\n'),
      constraints: activeRequest.constraints.join('\n'),
    });
    setEditing(true);
  }

  async function saveRequest() {
    if (!activeRequest) return;
    setBusy(true);
    try {
      await api.updateRequest(activeRequest.id, {
        title: form.title,
        prompt: form.prompt,
        acceptance: form.acceptance.split('\n'),
        constraints: form.constraints.split('\n'),
      });
      setEditing(false);
      await queryClient.invalidateQueries({ queryKey: ['studio', 'requests'] });
      toast.push(t('studio.requestSaved'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function exportCurrentScene() {
    if (!scene) return;
    setBusy(true);
    try {
      const result = await api.exportScene(scene.id);
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(t('studio.exported', { files: result.files }));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function markRequest(status: RequestSummary['status']) {
    if (!activeRequest) return;
    try {
      await api.setRequestStatus(activeRequest.id, status);
      await queryClient.invalidateQueries({ queryKey: ['studio', 'requests'] });
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  const bounds = scene?.layout.bounds ?? { width: 1, height: 1 };
  const box = useContainBox(canvasRef, bounds.width / bounds.height);
  const stageName = showScene && scene
    ? scene.name
    : (snapshot.data?.project.name ?? 'Project');
  const stageMeta = showScene && scene
    ? `${build?.engine ?? '—'} · ${scene.layout.buildings.length} ${t('common.buildings')} · ${formatDate(scene.createdAt, locale)}`
    : `${build?.engine ?? '—'} · ${snapshot.data?.assets.length ?? 0} ${t('common.assets')}`;

  return (
    <>
      <main
        className="mission-grid"
        // 收起时必须是**两列**：留一个 0px 的列会让后面两栏错位，产物压到检查器下面
        style={{
          gridTemplateColumns: railOpen
            ? `${sidebarWidth}px minmax(0, 1fr) 336px`
            : 'minmax(0, 1fr) 336px',
        }}
      >
        {railOpen && (
        <RequestRail
          requests={requests}
          activeId={activeRequest?.id}
          plan={activity?.plan}
          agent={agent.data}
          connected={agent.connected}
          onSelect={(id) => {
            setRequestId(id);
            setSelectedBuilding(undefined);
            setSource('scene');
          }}
          onCreate={createRequest}
          onChanged={() => void queryClient.invalidateQueries({ queryKey: ['studio'] })}
        />
        )}


        <section className="mission-col mission-col-stage" aria-label={t('studio.stage')}>
          <div className="stage-bar">
            <button
              className="icon-btn rail-toggle"
              type="button"
              title={railOpen ? t('studio.hideRequests') : t('studio.showRequests')}
              aria-label={railOpen ? t('studio.hideRequests') : t('studio.showRequests')}
              onClick={() => setRailOpen((current) => !current)}
            >
              ☰
            </button>
            <div className="stage-heading">
              <span className={`stage-dot ${latest?.ok ? 'ok' : latest ? 'bad' : ''}`} />
              <strong>{stageName}</strong>
              <small>{stageMeta}</small>
            </div>
            <div className="stage-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={stageTab === 'run'}
                className={`stage-tab ${stageTab === 'run' ? 'is-active' : ''}`}
                onClick={() => setStageTab('run')}
              >
                {t('studio.sessionTitle')}
                <span className="stage-tab-count">{sessionQuery.data?.entries.length ?? 0}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={stageTab === 'preview'}
                className={`stage-tab ${stageTab === 'preview' ? 'is-active' : ''}`}
                onClick={() => setStageTab('preview')}
              >
                {t('studio.stage')}
              </button>
            </div>
            <div className="stage-actions">
              <button className="icon-btn" type="button" title={t('studio.play')} onClick={() => void startPlaytest()}>
                <Icon name="play" />
              </button>
              <button
                className="icon-btn"
                type="button"
                title={t('studio.captureShot')}
                disabled={busy}
                onClick={() => void captureShot()}
              >
                <Icon name="image" />
              </button>
              <button
                className="icon-btn"
                type="button"
                title={t('studio.visualReview')}
                disabled={busy}
                onClick={() => void runVerify(true)}
              >
                <Icon name="check" />
              </button>
              <button
                className="icon-btn"
                type="button"
                title={t('studio.refresh')}
                onClick={() => void queryClient.invalidateQueries({ queryKey: ['studio'] })}
              >
                <Icon name="refresh" />
              </button>
            </div>
          </div>

          {stageTab === 'run' ? (
            // 看任务时最该看的是"它做了什么"，所以运行记录是默认页，占满整栏
            <section className="stage-run">
              <SessionView data={sessionQuery.data} />
            </section>
          ) : (
            <>
          <div className={`stage-canvas ${showScene ? 'is-scene' : ''}`} ref={canvasRef}>
            {playUrl ? (
              <iframe className="play-frame" title={t('studio.play')} src={playUrl} />
            ) : showScene && scene ? (
              <div
                className="stage-scene"
                style={box ? { width: box.width, height: box.height } : undefined}
                onClick={() => setSelectedBuilding(undefined)}
                role="presentation"
              >
                <div
                  className="stage-scene-art"
                  // 场景 SVG 是求解器直接产出的，坐标系和 layout 一致；
                  // 这里只负责显示，点选靠在上面盖一层透明格子。
                  dangerouslySetInnerHTML={{ __html: scene.svg }}
                />
                {scene.layout.buildings.map((building) => (
                  <button
                    key={building.id}
                    type="button"
                    className={`hitbox ${selectedBuilding === building.id ? 'is-selected' : ''}`}
                    style={{
                      left: `${(building.rect.x / bounds.width) * 100}%`,
                      top: `${(building.rect.y / bounds.height) * 100}%`,
                      width: `${(building.rect.w / bounds.width) * 100}%`,
                      height: `${(building.rect.h / bounds.height) * 100}%`,
                    }}
                    title={building.prefab}
                    aria-label={building.prefab}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedBuilding(building.id);
                    }}
                  />
                ))}
              </div>
            ) : source === 'build' && screenshot ? (
              <img src={screenshot} alt={t('studio.screenshot')} />
            ) : shotAvailable && shotMeta.data?.at ? (
              <img
                src={`/api/game/shot?t=${encodeURIComponent(shotMeta.data.at)}`}
                alt={t('studio.shotAlt')}
              />
            ) : (
              <div className="preview-empty">
                <div>
                  <strong>{t('studio.noScreenshot')}</strong>
                  <span>{t('studio.noScreenshotHint')}</span>
                  <button
                    className="button primary empty-cta"
                    type="button"
                    disabled={busy}
                    onClick={() => void captureShot()}
                  >
                    {t('studio.captureShot')}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="stage-strip" role="tablist" aria-label={t('studio.history')}>
            <button
              type="button"
              className={`stage-thumb ${source === 'build' ? 'is-active' : ''}`}
              onClick={() => setSource('build')}
            >
              <Icon name="folder" />
              <span>{t('studio.buildShot')}</span>
            </button>
            {scenes.slice(0, 7).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`stage-thumb ${source === 'scene' && activeSceneId === item.id ? 'is-active' : ''}`}
                title={`${item.name} · ${item.buildings} ${t('common.buildings')}`}
                onClick={() => {
                  setSource('scene');
                  setSceneId(item.id);
                  setSelectedBuilding(undefined);
                }}
              >
                <span className={`thumb-dot ${item.pass ? 'ok' : 'bad'}`} />
                <span>{item.name}</span>
              </button>
            ))}
            {/* 中栏已经显示游戏帧时不要再写"还没有场景"：那句话对这类工程是误导 */}
            {scenes.length === 0 && !shotAvailable && (
              <span className="context-path">{t('studio.noScenes')}</span>
            )}
          </div>

          <section className="studio-log" aria-label={t('studio.latestVerification')}>
            <div className="studio-log-head">
              <span>{t('studio.latestVerification')}</span>
              <span>{latest ? (latest.ok ? t('common.pass') : t('common.fail')) : t('studio.notRun')}</span>
            </div>
            <pre>{latest?.output ?? t('studio.noVerifyLog')}</pre>
          </section>
            </>
          )}
        </section>

        <aside className="mission-col mission-col-inspector" aria-label={t('studio.inspector')}>
          {activity && (activity.plan.length > 0 || activity.run || activity.markers.length > 0) ? (
            <section className="inspector-block activity-block">
              <div className="inspector-head">
                <span>{t('studio.activity')}</span>
                <span>
                  {activity.markers.length} {t('studio.markers')}
                </span>
              </div>

              {activity.plan.length > 0 ? (
                <div className="activity-plan">
                  <div className="activity-plan-head">
                    <strong>
                      {activity.plan.filter((item) => item.status === 'done').length}/{activity.plan.length}
                    </strong>
                    <span>{t('studio.planSteps')}</span>
                  </div>
                  <ul className="activity-plan-list">
                    {activity.plan.map((item) => (
                      <li key={item.title} className={`plan-${item.status}`}>
                        <span className="plan-dot" />
                        <span className="plan-title">{item.title}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* 运行状态在中间那张表的表头里（步数/失败数/结束原因），
                  这里不再重复一遍；右栏只回答"计划做到哪、留下了什么证据" */}

              {markerGroups.length > 0 ? (
                <div className="activity-markers">
                  {markerGroups.map((group) => (
                    // 90 个标记平铺没有信息量，按前缀分组后还剩多少一目了然；
                    // 点一下再看具体是哪几个
                    <button
                      key={group.prefix}
                      type="button"
                      className={`marker-chip ${openMarker === group.prefix ? 'is-open' : ''}`}
                      title={group.items.join('\n')}
                      onClick={() => setOpenMarker(openMarker === group.prefix ? undefined : group.prefix)}
                    >
                      {group.prefix}
                      <span className="marker-count">{group.items.length}</span>
                    </button>
                  ))}
                  {openMarker && (
                    <p className="marker-detail">
                      {markerGroups.find((group) => group.prefix === openMarker)?.items.join(' · ')}
                    </p>
                  )}
                </div>
              ) : null}
            </section>
          ) : null}
          {activeRequest ? (
            <section className="inspector-block">
              <div className="inspector-head">
                <span>{t('studio.requests')}</span>
                <span>{t(`studio.requestStatus.${activeRequest.status}`)}</span>
              </div>

              {editing ? (
                <div className="request-edit">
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
                    rows={3}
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
                  <div className="request-decide">
                    <button className="button primary" type="button" disabled={busy} onClick={() => void saveRequest()}>
                      {t('studio.save')}
                    </button>
                    <button className="button secondary" type="button" onClick={() => setEditing(false)}>
                      {t('studio.cancel')}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="inspector-title">
                    <strong>{activeRequest.title}</strong>
                    <button className="button secondary request-edit-btn" type="button" onClick={startEditing}>
                      {t('studio.editRequest')}
                    </button>
                  </div>
                  <p className="request-prompt">{activeRequest.prompt}</p>
                  {activeRequest.acceptance.length > 0 ? (
                    <ul className="request-items">
                      {activeRequest.acceptance.slice(0, 4).map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  ) : null}
                  <div className="request-stats">
                    <span>
                      {t('studio.requestScenes')} {activeRequest.stats.scenes}
                    </span>
                    <span>
                      {t('common.pass')} {activeRequest.stats.passed}
                    </span>
                    <span>
                      {t('studio.requestExports')} {activeRequest.stats.exports}
                    </span>
                  </div>
                  <button
                    className="button primary inspector-verify"
                    type="button"
                    disabled={busy}
                    onClick={() => void runRequest()}
                  >
                    <Icon name="play" /> {t('studio.runRequest')}
                  </button>
                  <button
                    className="button secondary inspector-verify"
                    type="button"
                    disabled={busy}
                    onClick={() => void buildFromRequest()}
                  >
                    <Icon name="layers" /> {t('studio.buildSceneFromRequest')}
                  </button>
                  <button
                    className="button secondary inspector-verify"
                    type="button"
                    disabled={busy || !scene}
                    onClick={() => void exportCurrentScene()}
                  >
                    <Icon name="download" /> {t('studio.exportScene')}
                  </button>
                  <a className="button secondary inspector-verify" href={`/scenes?request=${activeRequest.id}`}>
                    <Icon name="grid" /> {t('studio.openInScenes')}
                  </a>
                  <div className="request-decide">
                    <button className="button secondary" type="button" onClick={() => void markRequest('done')}>
                      {t('studio.markDone')}
                    </button>
                    <button className="button secondary" type="button" onClick={() => void markRequest('rejected')}>
                      {t('studio.markRejected')}
                    </button>
                  </div>
                </>
              )}
            </section>
          ) : null}

          {selectedBuilding && scene ? (
            <BuildingInspector
              scene={scene}
              buildingId={selectedBuilding}
              onClear={() => setSelectedBuilding(undefined)}
            />
          ) : null}

          <section className="inspector-block">
            <div className="inspector-head">
              <span>{t('studio.releaseGate')}</span>
              <span>{latest ? 'RUN' : 'NO RUN'}</span>
            </div>
            <div className="inspector-score">
              <strong>{passed}</strong>
              <span>/{gates.length || 3}</span>
              <small className={latest?.ok ? 'ok' : latest ? 'bad' : ''}>
                {latest ? (latest.ok ? t('studio.verified') : t('studio.needsFix')) : t('studio.notVerified')}
              </small>
            </div>
            <div className="inspector-gates">
              {gates.length === 0 && <p className="context-path">{t('studio.noRunRecorded')}</p>}
              {gates.map(([name, gate]) => (
                <GateRow key={name} name={name} gate={gate} />
              ))}
            </div>
            <button
              className="button primary inspector-verify"
              type="button"
              disabled={busy}
              onClick={() => void runVerify(false)}
            >
              <Icon name="check" /> {t('studio.runVerification')}
            </button>
          </section>

          <details className="inspector-details">
            <summary>{t('studio.details')}</summary>
            <div className="inspector-detail-body">
              <div className="context-title">
                <span>{t('studio.buildContract')}</span>
                <span>{build?.manifest && build?.lockfile ? t('studio.ready') : t('studio.incomplete')}</span>
              </div>
              <ul className="context-list">
                <li>
                  <span>{t('studio.manifest')}</span>
                  <strong>{build?.manifest ? t('common.present') : t('common.missing')}</strong>
                </li>
                <li>
                  <span>{t('studio.lockfile')}</span>
                  <strong>{build?.lockfile ? t('common.present') : t('common.missing')}</strong>
                </li>
              </ul>
              <div className="context-title">
                <span>{t('studio.session')}</span>
                <span>{build?.session ? `${build.session.steps ?? 0} ${t('studio.steps')}` : '—'}</span>
              </div>
              <p className="context-path">{snapshot.data?.project.root ?? '—'}</p>
              <div className="context-title">
                <span>{t('studio.recentRuns')}</span>
                <span>{build?.runs.length ?? 0}</span>
              </div>
              <div className="context-runs">
                {(build?.runs ?? []).slice(0, 5).map((run) => (
                  <div className="context-run" key={run.id}>
                    <span className={run.ok ? 'ok' : 'bad'}>{run.ok ? '✓' : '✕'}</span>
                    <span>{formatDate(run.createdAt, locale)}</span>
                    <span>{run.durationMs}ms</span>
                  </div>
                ))}
                {(build?.runs.length ?? 0) === 0 && <p className="context-path">{t('studio.noRuns')}</p>}
              </div>
            </div>
          </details>

          <div className="inspector-foot">
            <a className="button secondary" href="/assets">
              <Icon name="folder" /> {t('studio.assetCanvas')}
            </a>
          </div>
        </aside>
      </main>
    </>
  );
}
