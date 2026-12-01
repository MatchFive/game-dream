import type {
  AgentBatch,
  BadcaseExport,
  LibraryResponse,
  LibrarySprite,
  SceneArtTask,
  SceneArtworkPlan,
  SceneInsights,
  AgentMetricsPayload,
  HandoffCheck,
  SceneKit,
  SceneSummary,
  StoredScene,
  AgentSnapshots,
  AssetAgentRun,
  ComfyJob,
  PolicyPayload,
  PolicyRule,
  ProjectSnapshot,
  EngineSceneGrid,
  EngineSceneSummary,
  GameShotMeta,
  ProjectActivity,
  ProjectsPayload,
  RequestRecord,
  RequestStats,
  RequestSummary,
  SettingsPayload,
  StudioState,
  VerifyRun,
  SessionRound,
  SessionTranscript,
  WorkflowInfo,
} from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new ApiError(message, response.status);
  }
  return data as T;
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export const api = {
  state: () => request<StudioState>('/api/state'),
  project: () => request<ProjectSnapshot>('/api/project'),
  verify: (visual = false) => post<{ run: VerifyRun }>('/api/verify', { visual }),

  settings: () => request<SettingsPayload>('/api/settings'),
  saveSettings: (body: Record<string, unknown>) =>
    post<SettingsPayload>('/api/settings', body),
  projects: () => request<ProjectsPayload>('/api/projects'),
  createProject: (body: {
    name: string;
    prompt?: string;
    engine?: 'godot' | 'unity' | 'web';
    dir?: string;
  }) => post<{
    project: ProjectsPayload['projects'][number];
    note?: string;
    files?: string[];
  }>('/api/projects', body),
  openProject: (path: string, engine?: 'godot' | 'unity' | 'web') =>
    post<{ url: string; project: ProjectsPayload['projects'][number] }>(
      '/api/projects/open',
      engine ? { path, engine } : { path },
    ),

  agent: () => request<AgentSnapshots>('/api/agent'),
  startAgent: (body: {
    prompt: string;
    candidates?: number;
    maxSteps?: number;
    maxTokens?: number;
    maxCostUsd?: number;
    resume?: boolean;
    requestId?: string;
  }) => post<{ batch: AgentBatch }>('/api/agent/start', body),
  cancelBatch: (batchId: string) => post<unknown>(`/api/agent/batches/${batchId}/cancel`),
  retryBatch: (batchId: string) => post<{ batch: AgentBatch }>(`/api/agent/batches/${batchId}/retry`),
  deleteBatch: (batchId: string) =>
    request<unknown>(`/api/agent/batches/${batchId}`, { method: 'DELETE' }),
  clearBatches: () => request<unknown>('/api/agent/batches/clear', { method: 'DELETE' }),
  candidateDiff: (batchId: string, runId: string) =>
    request<{ diff: unknown }>(`/api/agent/batches/${batchId}/candidates/${runId}/diff`),
  applyCandidate: (batchId: string, runId: string) =>
    post<{ batch: AgentBatch }>(`/api/agent/batches/${batchId}/apply`, { runId }),
  rollbackBatch: (batchId: string) =>
    post<{ batch: AgentBatch }>(`/api/agent/batches/${batchId}/rollback`),
  approve: (batchId: string, runId: string, approvalId: string, allowed: boolean) =>
    post<unknown>(`/api/agent/batches/${batchId}/runs/${runId}/approval`, {
      approvalId,
      allowed,
    }),

  policy: () => request<PolicyPayload>('/api/agent/policy'),
  savePolicyTool: (tool: string, mode: PolicyRule['mode']) =>
    post<PolicyPayload>('/api/agent/policy', { tool, mode }),
  savePolicyDefault: (mode: PolicyRule['mode']) =>
    post<PolicyPayload>('/api/agent/policy', { default: true, mode }),
  addPolicyRule: (rule: PolicyRule) => post<PolicyPayload>('/api/agent/policy/rules', rule),
  deletePolicyRule: (index: number) =>
    request<PolicyPayload>(`/api/agent/policy/rules/${index}`, { method: 'DELETE' }),

  workflows: () =>
    request<{ workflows: WorkflowInfo[]; defaultImage?: string; defaultAudio?: string }>(
      '/api/workflows',
    ),
  activity: () => request<ProjectActivity>('/api/activity'),
  /**
   * 会话记录：`request` 限定哪条需求，`round` 指定哪一轮。
   * 都不给就是"最近的轮次"（老工程没有按轮归档时退回单文件）。
   */
  session: (params: { request?: string; round?: string } = {}) => {
    const search = new URLSearchParams();
    if (params.request) search.set('request', params.request);
    if (params.round) search.set('round', params.round);
    const suffix = search.toString();
    return request<SessionTranscript & { rounds?: SessionRound[]; roundId?: string }>(
      `/api/session${suffix ? `?${suffix}` : ''}`,
    );
  },
  gameShotMeta: () => request<GameShotMeta>('/api/game/shot/meta'),
  captureGameShot: () =>
    post<{ ok: boolean; at?: string; bytes?: number; error?: string }>('/api/game/shot', {}),
  requests: () => request<{ requests: RequestSummary[] }>('/api/requests'),
  createRequest: (body: { title?: string; prompt: string; engine?: string }) =>
    post<{ request: RequestRecord; stats: RequestStats }>('/api/requests', body),
  request: (id: string) =>
    request<{ request: RequestRecord; stats: RequestStats; scenes: SceneSummary[] }>(
      `/api/requests/${id}`,
    ),
  setRequestStatus: (id: string, status: RequestRecord['status'], notes?: string) =>
    post<{ request: RequestRecord }>(`/api/requests/${id}/status`, { status, notes }),
  updateRequest: (id: string, body: {
    title?: string;
    prompt?: string;
    acceptance?: string[];
    constraints?: string[];
    notes?: string;
  }) => post<{ request: RequestRecord; stats: RequestStats }>(`/api/requests/${id}`, body),

  scenes: () =>
    request<{
      scenes: SceneSummary[];
      engineScenes?: EngineSceneSummary[];
      engine?: string;
    }>('/api/scenes'),
  sceneInsights: () => request<{ insights: SceneInsights }>('/api/scenes/insights'),
  /** 执行分析：query 里带 ?request=... 就只看这条需求 */
  agentMetrics: (query = '') => request<AgentMetricsPayload>(`/api/agent/metrics${query}`),
  /** 可选的场景套件（下拉用）：套件决定地形配色和能用哪些 prefab */
  sceneKits: () => request<{ kits: SceneKit[] }>('/api/scenes/kits'),
  /** 引擎场景的格子（导出时写的 tilemap.json），页面据此画出引擎里那块地面 */
  engineScene: (path: string) =>
    request<EngineSceneGrid>(`/api/scenes/engine?path=${encodeURIComponent(path)}`),
  library: (query: { kind?: string; text?: string; prefab?: string; sheet?: string; tileable?: boolean; limit?: number } = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === '' || value === false) continue;
      params.set(key, value === true ? '1' : String(value));
    }
    const suffix = params.toString();
    return request<LibraryResponse>(`/api/library${suffix ? `?${suffix}` : ''}`);
  },
  setSpritePrefab: (body: { sheet: string; index: number; prefab: string | null }) =>
    post<{ sprite: LibrarySprite }>('/api/library/prefab', body),
  /** 删掉整张生成入库的图（文件 + 索引里的所有块） */
  deleteLibraryAsset: (sheet: string) =>
    request<{ file: string; sprites: number }>('/api/library/asset', {
      method: 'DELETE',
      body: JSON.stringify({ sheet }),
    }),
  /** 只从索引里移除这一块，图集文件不动 */
  deleteLibrarySprite: (body: { sheet: string; index: number }) =>
    request<{ remaining: number }>('/api/library/sprite', {
      method: 'DELETE',
      body: JSON.stringify(body),
    }),
  exportBadcase: (body: { kind: 'issue' | 'unmet'; key: string }) =>
    post<{ export: BadcaseExport }>('/api/scenes/insights/export', body),
  /** `artStale`：导出的 tiles/props 比素材旧；`integrated`：游戏代码里有没有引用它 */
  scene: (id: string) => request<{ scene: StoredScene; artStale?: boolean; integrated?: boolean }>(
    `/api/scenes/${id}`,
  ),
  /**
   * 生成一条"把这张场景接进游戏"的需求。
   *
   * 工具链不改游戏代码；这里只产出需求文本，交给项目 agent 去做。
   * `start: true` 会顺手把这一轮跑起来。
   */
  attachScene: (id: string, start = false) =>
    post<{ request: { id: string; title: string }; batchId?: string }>(
      `/api/scenes/${id}/attach`,
      { start },
    ),
  buildScene: (body: { prompt?: string; spec?: unknown; kitId?: string; preset?: 'center' | 'twin' | 'ring' | 'grid' | 'highstreet'; seed?: number; attempts?: number; requestId?: string }) =>
    post<{ scene: StoredScene; finished: boolean; failure?: string }>('/api/scenes', body),
  /** 套件素材盘点：缺哪些 prefab / 道具 / 地形 */
  sceneArtPlan: (kitId: string) =>
    request<{ plan: SceneArtworkPlan }>(`/api/scenes/art/plan?kit=${encodeURIComponent(kitId)}`),
  /** 缺口生成：后台串行跑，按 taskId 轮询进度 */
  generateSceneArt: (kitId: string) =>
    post<{ task: SceneArtTask }>('/api/scenes/art/generate', { kitId }),
  sceneArtTask: (taskId: string) =>
    request<{ task: SceneArtTask }>(`/api/scenes/art/generate?task=${encodeURIComponent(taskId)}`),
  /** 素材换过之后重画预览（存下来的 svg 不会自己变） */
  rerenderScene: (id: string) => post<{ scene: StoredScene }>(`/api/scenes/${id}/rerender`),
  reviewScene: (id: string, body: { verdict: 'good' | 'acceptable' | 'bad'; score?: number; notes?: string }) =>
    post<{ scene: StoredScene }>(`/api/scenes/${id}/review`, body),
  /**
   * 人改布局：挪建筑 / 转门。
   *
   * 服务端只做几何校验（出界/压房子/压城墙/压水），不重跑导航，所以返回的场景
   * 带 `edited` 标记——界面据此把"通过"显示成"校验已过期"。
   */
  editScene: (
    id: string,
    body:
      | { op: 'move'; buildingId: string; x: number; y: number }
      | { op: 'face'; buildingId: string; facing: number },
  ) => post<{ scene: StoredScene }>(`/api/scenes/${id}/edit`, body),
  exportScene: (id: string, engine: 'godot' = 'godot', artStyle: 'tile' | 'billboard' = 'billboard') =>
    post<{
      dir: string;
      files: number;
      summary: Record<string, unknown>;
      /** 交接检查：交给地编之前该看的几条 */
      handoff?: HandoffCheck[];
    }>(`/api/scenes/${id}/export`, {
      engine,
      artStyle,
    }),
  choosePath: (body: { kind: 'file' | 'folder'; title?: string; filter?: string }) =>
    post<{ path: string | null }>('/api/dialog', body),
  job: (id: string) => request<{ job: ComfyJob }>(`/api/jobs/${id}`),
  generate: (body: Record<string, unknown>) =>
    post<{ job: ComfyJob; jobs?: ComfyJob[] }>('/api/generate', body),
  packAtlas: (body: { assetIds: string[]; name?: string; fps?: number; loop?: boolean }) =>
    post<{ atlas: { assetId?: string; file?: string } }>('/api/animation/atlas', body),

  assetRaw: (id: string) => `/api/assets/${id}/raw`,
  renameAsset: (id: string, name: string) =>
    post<unknown>(`/api/assets/${id}/rename`, { name }),
  assetAgentList: () => request<{ runs: AssetAgentRun[] }>('/api/asset-agent'),
  assetAgentStart: (prompt: string) =>
    post<{ run: AssetAgentRun }>('/api/asset-agent/start', { prompt }),
  assetAgentGet: (id: string) => request<{ run: AssetAgentRun }>(`/api/asset-agent/${id}`),
  assetAgentCancel: (id: string) =>
    post<{ run: AssetAgentRun }>(`/api/asset-agent/${id}/cancel`),
  useAsset: (id: string, inBuild: boolean) =>
    post<unknown>(`/api/assets/${id}/use`, { inBuild }),
  upload: (name: string, data: string) => post<unknown>('/api/upload', { name, data }),
  /**
   * 把画布素材收进素材库（复制 → 切分 → 打标签 → 合并索引）。
   *
   * 同步接口：一张 4–10 秒（打标签要走一次视觉模型），前端按张显示进度。
   */
  ingest: (body: { assetIds: string[]; force?: boolean }) =>
    post<{
      ingested: Array<{ assetId: string; file: string; sprites: number; title?: string }>;
      indexFile: string;
      sheets: number;
      skipped?: number;
    }>('/api/library/ingest', body),
  saveCanvas: (canvas: { nodes: unknown[]; inBuild: string[] }) =>
    request<unknown>('/api/canvas', { method: 'PUT', body: JSON.stringify(canvas) }),

  playtestCapabilities: () =>
    request<{ web: boolean; godot: boolean }>('/api/playtest/capabilities'),
  startPlaytest: () => post<{ url?: string; mode?: string }>('/api/playtest/start'),
  stopPlaytest: () => post<unknown>('/api/playtest/stop'),
  visualReview: () => post<{ ok: boolean; detail?: string }>('/api/playtest/visual'),
};
