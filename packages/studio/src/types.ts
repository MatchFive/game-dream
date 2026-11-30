export type StudioAssetKind = 'concept' | 'sprite' | 'screenshot' | 'audio';
export type StudioAssetSource = 'project' | 'module' | 'evidence' | 'generated';

export interface StudioAsset {
  id: string;
  name: string;
  file: string;
  url: string;
  kind: StudioAssetKind;
  mime: string;
  bytes: number;
  source: StudioAssetSource;
  prompt?: string;
  seed?: string;
  inBuild: boolean;
  /** 像素尺寸（读 PNG header 得来，画布排版要用） */
  width?: number;
  height?: number;
}

export type CanvasNodeKind = 'brief' | 'asset' | 'group' | 'build' | 'animation' | 'ingest';

export interface CanvasNode {
  id: string;
  kind: CanvasNodeKind;
  x: number;
  y: number;
  width: number;
  height?: number;
  assetId?: string;
  assetIds?: string[];
  title?: string;
  /**
   * 血缘：这张图是怎么来的。
   *
   * 没有这些字段时，画布上的素材就是一堆孤立的图——看不出哪张是哪个的后代、
   * 也回不到当初的 prompt。重生成时会带着 parentId 建新节点，画布上因此能连成树。
   */
  prompt?: string;
  negative?: string;
  params?: {
    width?: number;
    height?: number;
    steps?: number;
    transparent?: boolean;
    /** 画风预设 id（web 侧 STYLE_PRESETS）；派生节点沿用它，不跟生成栏走 */
    style?: string;
  };
  parentId?: string;
  workflowId?: string;
  status?: 'queued' | 'running' | 'done' | 'error';
  error?: string;
  createdAt?: string;
  /**
   * 入库节点专用：这些节点被收进了素材库。
   *
   * 是多对一，所以不能用 parentId（那是单条血缘）。入库不改动源节点——
   * 它只记"我收过这几张"，删掉这个节点不会牵连原图。
   */
  sourceIds?: string[];
  /** 入库结果，节点上的"7 个精灵已入库"就靠它 */
  ingest?: { sprites: number; sheets: number; skipped?: number; indexFile?: string };
}

export interface CanvasState {
  nodes: CanvasNode[];
  inBuild: string[];
  updatedAt?: string;
}

export interface StudioProject {
  name: string;
  root: string;
}

export interface ComfyUiConfig {
  url: string;
  workflow: string;
  workflowsDir?: string;
}

export interface ComfyWorkflowInfo {
  id: string;
  name: string;
  description: string;
  kind: 'image' | 'audio';
  source: 'project' | 'workspace' | 'legacy' | 'builtin';
  valid: boolean;
  error?: string;
}

export interface StudioState {
  project: StudioProject;
  assets: StudioAsset[];
  canvas: CanvasState;
  comfyui: {
    url: string;
    workflow: string;
    workflowExists: boolean;
    workflows?: ComfyWorkflowInfo[];
    defaultWorkflow?: string;
    defaultAudio?: string;
    online: boolean;
  };
}

export type ComfyJobStatus = 'queued' | 'running' | 'done' | 'error';

export interface ComfyJob {
  id: string;
  status: ComfyJobStatus;
  prompt: string;
  /**
   * 显示名。调用方（画布）按内容起好名字传进来；
   * 没传就从 prompt 里猜——但猜出来的名字永远不如"生成它的那个人"取得准。
   */
  name?: string;
  transparent: boolean;
  seed: number;
  createdAt: string;
  updatedAt: string;
  progress: string;
  assetId?: string;
  error?: string;
  variant?: number;
  batchSize?: number;
  animationId?: string;
  frameIndex?: number;
  frameCount?: number;
  kind?: 'image' | 'audio';
  duration?: number;
  workflowId?: string;
  /**
   * 允许 agent 调的生成参数。没传就用图里写死的值——
   * "固定图、只开几个口子"里，口子就是这几个。
   */
  negative?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  /** 图生图的输入图：上传到 ComfyUI 后得到的文件名 */
  image?: string;
}
