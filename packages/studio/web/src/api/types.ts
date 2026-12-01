import type {
  AgentBatch,
  AgentEvent,
  CanvasNode,
  CanvasState,
  ComfyJob,
  SessionAcceptance,
  SessionEntry,
  SessionFinish,
  SessionRound,
  SessionTranscript,
  SessionTurn,
  StudioAsset,
  StudioState,
} from '@gamedream/studio';

export type {
  AgentBatch,
  AgentEvent,
  CanvasNode,
  CanvasState,
  ComfyJob,
  SessionAcceptance,
  SessionEntry,
  SessionFinish,
  SessionRound,
  SessionTranscript,
  SessionTurn,
  StudioAsset,
  StudioState,
};

export interface GateSnapshot {
  status: 'pass' | 'fail' | 'skip' | string;
  detail?: string;
  metrics?: Record<string, number>;
}

export interface VerifyRun {
  id: string;
  createdAt: string;
  durationMs: number;
  engine: 'present' | 'missing';
  gates: Record<string, GateSnapshot>;
  ok: boolean;
  output?: string;
}

export interface SessionSummary {
  steps?: number;
  generation?: number;
  finished?: boolean;
  updatedAt?: string;
  eventCount?: number;
  path: string;
}

export interface ProjectBuild {
  engine: 'godot' | 'unity' | 'web' | 'unknown';
  manifest: boolean;
  lockfile: boolean;
  screenshot?: { file: string; url: string };
  runs: VerifyRun[];
  latestRun?: VerifyRun;
  session?: SessionSummary;
}

export interface ProjectSnapshot {
  project: { name: string; root: string };
  assets: StudioAsset[];
  canvas: CanvasState;
  build: ProjectBuild;
  comfyui: {
    url: string;
    workflow: string;
    workflowExists: boolean;
    online: boolean;
  };
}

export interface AgentSnapshots {
  active?: AgentBatch;
  batches: AgentBatch[];
  queued?: Array<{ id: string; status: string }>;
}

export interface PublicSettings {
  model: {
    provider: 'auto' | 'fake' | 'openai';
    model: string;
    baseUrl: string;
    hasApiKey: boolean;
  };
  image: { url: string; workflow: string; workflowsDir: string };
  engines: { godotBin: string; unityBin: string };
  agent: { skillsDirs: string[]; mcpConfigs: string[] };
  projects: { root: string };
  art: { library: string };
  layout: { sidebarWidth: number };
}

export interface SettingsPayload {
  settings: PublicSettings;
  workspace: string;
  /** `<workspace>/.gamedream/studio/settings.json`，设置页要显示它 */
  settingsFile?: string;
}

export interface ProjectRecord {
  name: string;
  path: string;
  current?: boolean;
  engine?: string;
}

export interface EngineSceneSummary {
  path: string;
  name: string;
  modifiedAt: string;
  /** 场景目录（相对工程根） */
  dir: string;
  /** 导出时写的格子摘要；没有就只能列个名字，别假装能预览 */
  tilemap: { width: number; height: number; tiles: number; atlas: string } | null;
}

/** `tilemap.json`：Godot 的 TileMapLayer 与场景页读的同一份格子 */
export interface EngineTilemap {
  schema: number;
  tileSize: number;
  atlas: string;
  totalTiles: number;
  start: Record<string, number>;
  variants: Record<string, number>;
  layers: Array<{ name: string; cells: Array<{ x: number; y: number; atlas: number }> }>;
  counts: Record<string, number>;
  width: number;
  height: number;
  tiles: number;
}

/** 叠加层：建筑/道具/锚点只在 layout.json 里，瓦片层没有它们 */
export interface EngineOverlay {
  buildings: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    prefab: string;
    color: string;
    floors: number;
    /** 导出时写进 art/<prefab>.png 的立绘；没有就退回色块 */
    artUrl?: string | null;
  }>;
  props: Array<{ x: number; y: number; type: string }>;
  anchors: Array<{ x: number; y: number; kind: string }>;
  gates: Array<{ x: number; y: number; width: number; facing: number }>;
  propsUrl?: string | null;
}

export interface EngineSceneGrid {
  path: string;
  dir: string;
  tilemap: EngineTilemap;
  overlay: EngineOverlay | null;
  atlasUrl: string;
}

export interface ProjectsPayload {
  workspace: string;
  /** 工程实际放的目录；和工作区不同根时这里会不一样 */
  projectsRoot?: string;
  current: string;
  projects: ProjectRecord[];
}

export interface WorkflowInfo {
  id: string;
  name: string;
  description: string;
  kind: 'image' | 'audio';
  source: string;
  valid: boolean;
  error?: string;
}

export interface AssetAgentEvent {
  seq: number;
  at: string;
  type: string;
  tool?: string;
  ok?: boolean;
  output?: string;
  data?: unknown;
  error?: string;
}

export interface AssetAgentRun {
  id: string;
  prompt: string;
  status: 'running' | 'finished' | 'failed' | 'canceled';
  createdAt: string;
  finishedAt?: string;
  events: AssetAgentEvent[];
  result?: Record<string, unknown>;
  error?: string;
}

export interface PolicyRule {
  tool: string;
  mode: 'allow' | 'ask' | 'deny';
  arg?: string;
  prefix?: string;
  reason?: string;
}

export interface PolicyPayload {
  policy: {
    default?: 'allow' | 'ask' | 'deny';
    tools?: Record<string, 'allow' | 'ask' | 'deny'>;
    rules?: PolicyRule[];
  };
  availableTools: string[];
  source: string;
}

export interface SceneReview {
  verdict: 'good' | 'acceptable' | 'bad';
  score?: number;
  notes?: string;
  at: string;
}

/** 一条交接检查：能不能直接交给地编 */
export interface HandoffCheck {
  id: string;
  label: string;
  pass: boolean;
  detail: string;
}

/** 场景套件：决定地形配色与可用的 prefab（也决定"这是村落还是演武场"） */
export interface SceneKit {
  id: string;
  name: string;
  style: string;
  prefabs: number;
}

export interface SceneSummary {
  id: string;
  name: string;
  createdAt: string;
  buildings: number;
  pass: boolean;
  issues: string[];
  /** 模型声明"这份 format 做不到"的需求 */
  unmet: string[];
  attempts: number;
  review?: SceneReview;
}

export interface StoredScene {
  id: string;
  name: string;
  createdAt: string;
  /** 人改过布局：此时 validation 已经过期，界面要标出来而不是挂绿点 */
  edited?: { at: string; ops: number };
  spec: { unmet?: string[]; [key: string]: unknown };
  layout: {
    /** 用哪个套件解的：素材缺口、地形贴图都按它找 */
    kitId: string;
    buildings: Array<{
      id: string;
      prefab: string;
      rect: { x: number; y: number; w: number; h: number };
      role?: string;
      /** 0=北 1=东 2=南 3=西 */
      facing?: number;
      floors?: number;
      band?: 'main' | 'street' | 'back' | 'yard' | 'outskirt';
      elevation?: number;
      /** 门前那一格，[x, y]（和 layout 的 point 一致，不是 {x,y}） */
      entrance?: [number, number];
      typology?: 'street-wall' | 'courtyard' | 'standalone';
      color?: string;
      roof?: string;
    }>;
    props: Array<{ id: string; type: string; at?: { x: number; y: number } }>;
    lots: Array<{ id: string; kind: string }>;
    anchors: Array<{ id: string; kind: string }>;
    bounds: { width: number; height: number };
  };
  validation: { pass: boolean; metrics: Record<string, number>; issues: Array<{ code: string; detail: string }> };
  svg: string;
  traceId: string;
  attempts: number;
  review?: SceneReview;
}

export interface InsightSample {
  id: string;
  name: string;
  createdAt: string;
  buildings: number;
  pass: boolean;
  verdict?: 'good' | 'acceptable' | 'bad';
  /** 命中该簇的原始措辞 */
  raw: string[];
}

export interface InsightCluster {
  kind: 'issue' | 'unmet';
  key: string;
  count: number;
  bad: number;
  variants: string[];
  samples: InsightSample[];
}

export interface SceneInsights {
  totals: { scenes: number; pass: number; fail: number; withUnmet: number; reviewed: number };
  issues: InsightCluster[];
  unmet: InsightCluster[];
}

export interface BadcaseExport {
  file: string;
  count: number;
  kind: 'issue' | 'unmet';
  key: string;
}

export interface LibrarySummary {
  model: string;
  createdAt: string;
  source: string;
  sheets: number;
  sprites: number;
  kinds: Record<string, number>;
  prefabs: Record<string, number>;
  tileable: number;
}

export interface LibraryState {
  ready: boolean;
  indexPath: string;
  /** 索引指向的素材库还在不在（换机器/移盘会失效） */
  sourceExists: boolean;
  summary?: LibrarySummary;
}

export interface SceneArtworkItem {
  kind: 'prefab' | 'prop' | 'tile';
  id: string;
  status: 'ready' | 'missing';
  source?: string;
  prompt?: string;
}

/** 套件素材盘点：哪些有、哪些缺口（缺的要么去素材库标 prefab，要么让 ComfyUI 生成） */
export interface SceneArtworkPlan {
  kitId: string;
  dir: string;
  items: SceneArtworkItem[];
  ready: number;
  missing: number;
}

export interface SceneArtTask {
  id: string;
  kitId: string;
  total: number;
  done: number;
  status: 'running' | 'done' | 'failed';
  current?: string;
  log: Array<{ id: string; kind: string; ok: boolean; detail?: string }>;
}

export interface LibrarySprite {
  id: string;
  sheet: string;
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: string;
  label: string;
  tags: string[];
  prefab: string | null;
  tileable: boolean;
  thumb: string;
  /** 图集文件名（相对素材库） */
  file: string;
  /** 这张图是生成入库的（素材库/ingested/），可以连文件一起删 */
  generated: boolean;
  /** 同一张图集切出多少块 */
  sheetSprites: number;
}

export interface LibraryResponse {
  library: LibraryState;
  sprites: LibrarySprite[];
}

export interface RequestSceneRef {
  sceneId: string;
  at: string;
  pass?: boolean;
  buildings?: number;
}

export interface RequestStats {
  scenes: number;
  passed: number;
  batches: number;
  exports: number;
}

export interface RequestRecord {
  schema: 1;
  id: string;
  title: string;
  prompt: string;
  engine?: string;
  createdAt: string;
  updatedAt: string;
  status: 'open' | 'running' | 'done' | 'rejected';
  scenes: RequestSceneRef[];
  batches: Array<{ batchId: string; at: string }>;
  exports: Array<{ at: string; dir: string; files?: number }>;
  acceptance: string[];
  constraints: string[];
  notes?: string;
}

export interface RequestSummary extends RequestRecord {
  stats: RequestStats;
}

export interface ActivityPlanItem {
  title: string;
  status: 'pending' | 'active' | 'done' | string;
}

export interface ActivityRun {
  steps: number;
  finished?: boolean;
  lastEventAt?: string;
  tools: Array<{ tool: string; count: number }>;
  failures: string[];
  recent: Array<{ tool: string; ok: boolean }>;
}

export interface ProjectActivity {
  plan: ActivityPlanItem[];
  planUpdatedAt?: string;
  run?: ActivityRun;
  markers: string[];
}

export interface GameShotMeta {
  available: boolean;
  at?: string;
  bytes?: number;
}

/**
 * `GET /api/agent/metrics` 的返回。
 *
 * 只声明界面用得到的字段：报告背后还有逐轮明细、按请求聚合，
 * 那些走 `gamedream report --json`，不必都塞进前端类型里。
 */
export interface AgentMetricsFinding {
  severity: 'high' | 'medium' | 'low';
  title: string;
  evidence: string;
  action: string;
}

export interface AgentMetricsPayload {
  metrics: {
    root: string;
    totals: {
      rounds: number;
      steps: number;
      calls: number;
      ok: number;
      failed: number;
      okRate: number;
      finished: number;
      effectiveWrites: number;
      mirrorWrites: number;
      files: number;
      added: number;
      removed: number;
    };
    rounds: Array<{
      roundId: string;
      steps: number;
      calls: number;
      okRate: number;
      finished: boolean;
      reason?: string;
      firstChangeStep: number | null;
      files: Array<{ path: string; added: number; removed: number }>;
    }>;
    waste: Record<string, number>;
  };
  findings: AgentMetricsFinding[];
}
