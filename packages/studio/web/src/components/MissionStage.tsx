import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  GateSnapshot,
  RequestSummary,
  SceneSummary,
  StoredScene,
  VerifyRun,
} from '../api/types';
import { gateStatusClass, gateStatusKey } from '../lib/gates';
import { formatDate, useI18n } from '../i18n';
import { Icon } from './Sprite';
import { AgentAnalysis } from './AgentAnalysis';

export type StageTab = 'preview' | 'scene' | 'verify' | 'analysis';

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
  onFace,
}: {
  scene: StoredScene;
  buildingId: string;
  onClear: () => void;
  onFace: (facing: number) => void;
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
    [t('studio.entrance'), building.entrance ? `${building.entrance[0]},${building.entrance[1]}` : '—'],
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
      {/* 门朝哪面：四个方向比一个下拉快，也顺手能看出"现在是哪个" */}
      <div className="facing-row" role="group" aria-label={t('studio.facing')}>
        {FACING.map((name, index) => (
          <button
            key={name}
            type="button"
            className={`facing-btn ${building.facing === index ? 'is-on' : ''}`}
            aria-pressed={building.facing === index}
            onClick={() => onFace(index)}
          >
            {t(`studio.facing.${name}`)}
          </button>
        ))}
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

interface MissionStageProps {
  tab: StageTab;
  onTab: (tab: StageTab) => void;
  stageName: string;
  stageMeta: string;
  latest?: VerifyRun;
  shotAvailable: boolean;
  shotAt?: string;
  screenshot?: string;
  playUrl?: string;
  scene?: StoredScene;
  scenes: SceneSummary[];
  activeSceneId?: string;
  onScene: (id: string) => void;
  selectedBuilding?: string;
  onSelectBuilding: (id?: string) => void;
  /** 人改布局（拖建筑 / 转门）：服务端会重渲染 SVG 并把校验标成过期 */
  onEditBuilding: (
    edit:
      | { op: 'move'; buildingId: string; x: number; y: number }
      | { op: 'face'; buildingId: string; facing: number },
  ) => void;
  markers: string[];
  request?: RequestSummary;
  busy: boolean;
  onPlay: () => void;
  onCapture: () => void;
  onVisualReview: () => void;
  onExport: () => void;
  onBuildScene: () => void;
  onVerify: () => void;
}

/**
 * 右栏：只看产物。
 *
 * 三个页签各回答一个问题——预览"游戏现在长什么样"、场景"布局是什么"、
 * 验证"凭什么说它成了"。之前这三件事和计划、需求、批次挤在两张卡里，
 * 找到任何一个都要先辨认它属于哪张卡。
 */
export function MissionStage({
  tab,
  onTab,
  stageName,
  stageMeta,
  latest,
  shotAvailable,
  shotAt,
  screenshot,
  playUrl,
  scene,
  scenes,
  activeSceneId,
  onScene,
  selectedBuilding,
  onSelectBuilding,
  onEditBuilding,
  markers,
  request,
  busy,
  onPlay,
  onCapture,
  onVisualReview,
  onExport,
  onBuildScene,
  onVerify,
}: MissionStageProps) {
  const { t, locale } = useI18n();
  const canvasRef = useRef<HTMLDivElement>(null);
  const bounds = scene?.layout.bounds ?? { width: 1, height: 1 };
  const box = useContainBox(canvasRef, bounds.width / bounds.height);
  const gates = Object.entries(latest?.gates ?? {});
  const passed = gates.filter(([, gate]) => gate.status === 'pass').length;

  /** 验收标记按前缀分组：GAMEDREAM_ARENA_ART_OK → ARENA_ART */
  const markerGroups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const marker of markers) {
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
  }, [markers]);
  const [openMarker, setOpenMarker] = useState<string>();
  /**
   * 拖动中的建筑。
   *
   * 拖拽期间只改 transform，松手才提交——每个 pointermove 都发一次请求既慢，
   * 也会让服务端反复重渲染 SVG。
   */
  const [drag, setDrag] = useState<{
    id: string;
    /** 按下时的鼠标位置：位移一律相对它算，别用元素自己的 rect——元素已经被 transform 挪走了 */
    fromX: number;
    fromY: number;
    dx: number;
    dy: number;
    moved: boolean;
  }>();

  return (
    <section className="mission-stage" aria-label={t('studio.stage')}>
      <div className="stage-bar">
        <div className="stage-heading">
          <span className={`stage-dot ${latest?.ok ? 'ok' : latest ? 'bad' : ''}`} />
          <strong>{stageName}</strong>
          <small>{stageMeta}</small>
        </div>
        <div className="stage-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'preview'}
            className={`stage-tab ${tab === 'preview' ? 'is-active' : ''}`}
            onClick={() => onTab('preview')}
          >
            {t('studio.tabPreview')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'scene'}
            className={`stage-tab ${tab === 'scene' ? 'is-active' : ''}`}
            onClick={() => onTab('scene')}
          >
            {t('studio.tabScene')}
            {scenes.length > 0 && <span className="stage-tab-count">{scenes.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'verify'}
            className={`stage-tab ${tab === 'verify' ? 'is-active' : ''}`}
            onClick={() => onTab('verify')}
          >
            {t('studio.tabVerify')}
            {latest && (
              <span className={`stage-tab-count ${latest.ok ? 'ok' : 'bad'}`}>
                {passed}/{gates.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'analysis'}
            className={`stage-tab ${tab === 'analysis' ? 'is-active' : ''}`}
            onClick={() => onTab('analysis')}
          >
            {t('studio.tabAnalysis')}
          </button>
        </div>
        <div className="stage-actions">
          <button className="icon-btn" type="button" title={t('studio.play')} onClick={onPlay}>
            <Icon name="play" />
          </button>
          <button
            className="icon-btn"
            type="button"
            title={t('studio.captureShot')}
            disabled={busy}
            onClick={onCapture}
          >
            <Icon name="image" />
          </button>
          <button
            className="icon-btn"
            type="button"
            title={t('studio.visualReview')}
            disabled={busy}
            onClick={onVisualReview}
          >
            <Icon name="check" />
          </button>
        </div>
      </div>

      {tab === 'preview' && (
        <>
          <div className={`stage-canvas ${playUrl ? '' : 'is-scene'}`} ref={canvasRef}>
            {playUrl ? (
              <iframe className="play-frame" title={t('studio.play')} src={playUrl} />
            ) : screenshot ? (
              <img src={screenshot} alt={t('studio.screenshot')} />
            ) : shotAvailable && shotAt ? (
              <img src={`/api/game/shot?t=${encodeURIComponent(shotAt)}`} alt={t('studio.shotAlt')} />
            ) : (
              <div className="preview-empty">
                <div>
                  <strong>{t('studio.noScreenshot')}</strong>
                  <span>{t('studio.noScreenshotHint')}</span>
                  <button
                    className="button primary empty-cta"
                    type="button"
                    disabled={busy}
                    onClick={onCapture}
                  >
                    {t('studio.captureShot')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {tab === 'scene' && (
        <>
          {scene?.edited && (
            <p className={`stage-stale ${scene.validation.pass ? '' : 'is-bad'}`}>
              {t(
                scene.validation.pass ? 'studio.editedOk' : 'studio.editedBad',
                {
                  at: scene.edited.at.slice(0, 16).replace('T', ' '),
                  issues: scene.validation.issues.map((issue) => issue.code).join(' · '),
                },
              )}
            </p>
          )}
          <div className="stage-stats">
            <span>
              {t('studio.requestScenes')} <strong>{request?.stats.scenes ?? scenes.length}</strong>
            </span>
            <span>
              {t('common.pass')} <strong>{request?.stats.passed ?? 0}</strong>
            </span>
            <span>
              {t('studio.requestExports')} <strong>{request?.stats.exports ?? 0}</strong>
            </span>
            <span className="stage-stats-actions">
              {request && (
                <button className="button secondary" type="button" disabled={busy} onClick={onBuildScene}>
                  <Icon name="layers" /> {t('studio.buildSceneFromRequest')}
                </button>
              )}
              <button className="button secondary" type="button" disabled={busy || !scene} onClick={onExport}>
                <Icon name="download" /> {t('studio.exportScene')}
              </button>
            </span>
          </div>

          {/* 说清楚这是什么：俯视布局预览不是游戏画面，之前看图的人以为"没更新素材" */}
          <p className="context-path stage-scene-hint">{t('studio.scenePreviewHint')}</p>
          <div className={`stage-canvas ${scene ? 'is-scene' : ''}`} ref={canvasRef}>
            {scene ? (
              <div
                className="stage-scene"
                style={box ? { width: box.width, height: box.height } : undefined}
                onClick={() => onSelectBuilding(undefined)}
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
                      // 拖拽中只挪位置，松手才提交
                      transform: drag?.id === building.id
                        ? `translate(${drag.dx}px, ${drag.dy}px)`
                        : undefined,
                      cursor: drag ? 'grabbing' : 'grab',
                    }}
                    title={`${building.prefab} · ${t('studio.dragHint')}`}
                    aria-label={building.prefab}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      event.currentTarget.setPointerCapture(event.pointerId);
                      setDrag({
                        id: building.id,
                        fromX: event.clientX,
                        fromY: event.clientY,
                        dx: 0,
                        dy: 0,
                        moved: false,
                      });
                    }}
                    onPointerMove={(event) => {
                      if (drag?.id !== building.id) return;
                      const dx = event.clientX - drag.fromX;
                      const dy = event.clientY - drag.fromY;
                      setDrag({ ...drag, dx, dy, moved: drag.moved || Math.abs(dx) + Math.abs(dy) > 4 });
                    }}
                    onPointerUp={() => {
                      if (drag?.id !== building.id) return;
                      const { dx, dy, moved } = drag;
                      setDrag(undefined);
                      if (!moved) {
                        onSelectBuilding(building.id);
                        return;
                      }
                      const cells = box
                        ? {
                            x: Math.round((dx / box.width) * bounds.width),
                            y: Math.round((dy / box.height) * bounds.height),
                          }
                        : { x: 0, y: 0 };
                      if (cells.x === 0 && cells.y === 0) {
                        onSelectBuilding(building.id);
                        return;
                      }
                      onEditBuilding({
                        op: 'move',
                        buildingId: building.id,
                        x: building.rect.x + cells.x,
                        y: building.rect.y + cells.y,
                      });
                    }}
                    onPointerCancel={() => setDrag(undefined)}
                    onClick={(event) => event.stopPropagation()}
                  />
                ))}
              </div>
            ) : (
              <div className="preview-empty">
                <div>
                  <strong>{t('studio.noScenes')}</strong>
                  <span>{t('studio.noScenesHint')}</span>
                  {request && (
                    <button
                      className="button primary empty-cta"
                      type="button"
                      disabled={busy}
                      onClick={onBuildScene}
                    >
                      {t('studio.buildSceneFromRequest')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="stage-strip" role="tablist" aria-label={t('studio.history')}>
            {scenes.slice(0, 8).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`stage-thumb ${activeSceneId === item.id ? 'is-active' : ''}`}
                title={`${item.name} · ${item.buildings} ${t('common.buildings')}`}
                onClick={() => {
                  onScene(item.id);
                  onSelectBuilding(undefined);
                }}
              >
                <span className={`thumb-dot ${item.pass ? 'ok' : 'bad'}`} />
                <span>{item.name}</span>
              </button>
            ))}
            {scenes.length === 0 && <span className="context-path">{t('studio.noScenes')}</span>}
          </div>

          {selectedBuilding && scene && (
            <BuildingInspector
              scene={scene}
              buildingId={selectedBuilding}
              onClear={() => onSelectBuilding(undefined)}
              onFace={(facing) => onEditBuilding({ op: 'face', buildingId: selectedBuilding, facing })}
            />
          )}
        </>
      )}

      {tab === 'analysis' && <AgentAnalysis requestId={request?.id} />}

      {tab === 'verify' && (
        <div className="verify-grid">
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
              onClick={onVerify}
            >
              <Icon name="check" /> {t('studio.runVerification')}
            </button>
          </section>

          <section className="inspector-block">
            <div className="inspector-head">
              <span>{t('studio.markers')}</span>
              <span>{markers.length}</span>
            </div>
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
            ) : (
              <p className="context-path">{t('studio.noMarkers')}</p>
            )}
          </section>

          <section className="stage-verify-log">
            <div className="inspector-head">
              <span>{t('studio.latestVerification')}</span>
              <span>{latest ? (latest.ok ? t('common.pass') : t('common.fail')) : t('studio.notRun')}</span>
            </div>
            <pre>{latest?.output ?? t('studio.noVerifyLog')}</pre>
          </section>
        </div>
      )}

      <div className="stage-foot">
        <span className="context-path">
          {latest ? formatDate(latest.createdAt, locale) : '—'}
        </span>
      </div>
    </section>
  );
}
