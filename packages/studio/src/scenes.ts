import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createProvider, type ModelProvider } from '@gamedream/agent';
import { loadStudioSettings, studioEnv } from './settings.js';
import { planKitArtwork, type ArtworkPlan } from './scene-art.js';
import {
  appendTrace,
  buildSceneWithTrace,
  builtinKits,
  exportGodotScene,
  findBuiltinKit,
  hashLayout,
  loadKit,
  parseSceneSpec,
  pickKitForPrompt,
  renderSceneSvg,
  revalidateLayout,
  runSceneAgent,
  writeKitArtwork,
  villageEuroKit,
  type Kit,
  type SceneLayout,
  type SceneSpec,
  type SceneValidation,
} from '@gamedream/scene';

export interface SceneReview {
  verdict: 'good' | 'acceptable' | 'bad';
  score?: number;
  notes?: string;
  at: string;
}

export interface StoredScene {
  id: string;
  name: string;
  createdAt: string;
  spec: SceneSpec;
  layout: SceneLayout;
  validation: SceneValidation;
  svg: string;
  traceId: string;
  attempts: number;
  review?: SceneReview;
  /**
   * 人改过布局（拖建筑 / 改朝向）。
   *
   * 一旦有它，`validation` 就是**过期**的：那是求解完那一刻的结果，
   * 人挪过房子之后没重跑导航。界面上必须标出来，否则一个绿点会骗人。
   */
  edited?: { at: string; ops: number };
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

export interface BuildSceneInput {
  spec?: unknown;
  prompt?: string;
  kitId?: string;
  /**
   * 布局骨架。模型自己会写，但页面要能直接选——"两块台对峙"还是"一条街"，
   * 是结构选择，不是让模型猜出来的口味。给了就覆盖，然后重解一次（秒级，不调模型）。
   *
   * 两组值互不相通：arena 认 center/twin/ring，聚落认 grid/highstreet。
   */
  preset?: 'center' | 'twin' | 'ring' | 'grid' | 'highstreet';
  kitPath?: string;
  seed?: number;
  attempts?: number;
  traceFile?: string;
  /** 素材库目录：建场景前先按索引把缺的 prefab/prop/tile 补进 kit 素材目录 */
  libraryDir?: string;
  env?: NodeJS.ProcessEnv;
  /** 显式传入的 provider：CLI 的 --provider fake 靠它，测试也不必碰真模型 */
  provider?: ModelProvider;
  /**
   * 指定目录名。给了就用它（配合 overwrite 可以「重建同一个场景」），
   * 不给则按 stableId 决定是否带时间戳——见下。
   */
  id?: string;
  /**
   * 用稳定目录名（`<spec.id>`）而不是 `<spec.id>-<时间戳>`。
   *
   * Studio 是人点按钮，多存几份历史版本无所谓；CLI / 项目 agent 是脚本化的，
   * 每跑一次多一个目录会让 `game/scenes/` 长成垃圾场，游戏侧也没法固定 preload 路径。
   */
  stableId?: boolean;
  /** 目录已存在时覆盖它（只在 id/stableId 指定时才有意义） */
  overwrite?: boolean;
  /** 每次尝试结束就回调：CLI 要打进度，Studio 不需要 */
  onAttempt?: (index: number, layout: SceneLayout, validation: SceneValidation, finished: boolean) => void;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** 项目自带的美术素材目录：<project>/.gamedream/studio/art/<kitId>/<prefab>.png */
export function artDir(root: string): string {
  return join(root, '.gamedream', 'studio', 'art');
}

/**
 * 贴图引用：用稳定的 URL 而不是 base64 内嵌。
 * 一套 1024² 贴图内嵌会让 SVG 涨到几 MB，页面直接卡死。
 */
/** 读 PNG 头拿尺寸，billboard 模式按长宽比决定向上溢出多少。 */
function pngSizeOf(file: string): { width: number; height: number } | undefined {
  try {
    const buffer = readFileSync(file);
    if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return undefined;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } catch {
    return undefined;
  }
}

function artSizeFor(root: string, kitId: string): (prefab: string) => { width: number; height: number } | undefined {
  const dir = join(artDir(root), kitId);
  const cache = new Map<string, { width: number; height: number } | undefined>();
  return (prefab) => {
    if (!cache.has(prefab)) cache.set(prefab, pngSizeOf(join(dir, `${prefab}.png`)));
    return cache.get(prefab);
  };
}

function artUrlFor(root: string, kitId: string, prefabIds: Iterable<string>): (prefab: string) => string | undefined {
  const dir = join(artDir(root), kitId);
  const available = new Set<string>();
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.png')) available.add(file.slice(0, -4));
    }
  }
  const wanted = new Set(prefabIds);
  return (prefab) => (wanted.has(prefab) && available.has(prefab) ? `/api/scenes/art/${kitId}/${prefab}.png` : undefined);
}

/**
 * 地形/道具贴图的 URL。
 *
 * 约定与导出器一致（`<kit>/tiles/<terrain>.png`、`<kit>/props/<kind>.png`）。文件在就给
 * URL、不在就返回 undefined——渲染器据此退回色块/程序图标，页面和引擎不会各画一套。
 */
function tileUrlFor(root: string, kitId: string): (terrain: string) => string | undefined {
  const dir = join(artDir(root), kitId, 'tiles');
  const available = new Set<string>();
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      // ground-1.png 这类变体在预览里只用第一张：页面是给人看结构的，不是看铺砖随机性
      const match = file.match(/^([a-z]+)(?:-\d+)?\.png$/);
      if (match && !available.has(match[1])) available.add(match[1]);
    }
  }
  return (terrain) => (available.has(terrain) ? `/api/scenes/art/${kitId}/tiles/${terrain}.png` : undefined);
}

function propUrlFor(root: string, kitId: string): (kind: string) => string | undefined {
  const dir = join(artDir(root), kitId, 'props');
  const available = new Set<string>();
  if (existsSync(dir)) {
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.png')) available.add(file.slice(0, -4));
    }
  }
  return (kind) => (available.has(kind) ? `/api/scenes/art/${kitId}/props/${kind}.png` : undefined);
}

/** 预览与重建共用的渲染参数：一处配齐，画面各处一致 */
function renderOptions(root: string, kitId: string, prefabs: Iterable<string>) {
  return {
    artUrl: artUrlFor(root, kitId, prefabs),
    artSize: artSizeFor(root, kitId),
    artStyle: 'billboard' as const,
    tileUrl: tileUrlFor(root, kitId),
    propUrl: propUrlFor(root, kitId),
  };
}

/**
 * 建场景前先补素材：素材库里标了 prefab 的图直接裁出来用。
 *
 * 以前这里只会"没有就画占位方块"——于是素材库里有对得上的图（索引里写着
 * `market-hall`）也永远用不上，页面上一堆色块，还没人知道缺什么。
 * 现在：先按索引补，补不到的进 plan.missing，页面据此提示、点一下就去生成。
 */
export function ensureArtwork(
  root: string,
  kit: Kit,
  options: { libraryDir?: string } = {},
): { dir: string; count: number; created: boolean; plan: ArtworkPlan } {
  const plan = planKitArtwork(root, kit, {
    ...(options.libraryDir ? { libraryDir: options.libraryDir } : {}),
    importMissing: true,
  });
  return { dir: plan.dir, count: plan.ready, created: plan.ready > 0, plan };
}

/**
 * 导出文件是不是比素材旧了。
 *
 * 预览是**实时**画的（scene.svg 每次素材变化会重画），但导出的
 * `game/scenes/<id>/tiles.png`、`props.png`、`art/` 是**快照**：素材补进来之后
 * 不重新导出，游戏里跑的还是旧图。页面上必须说清楚这件事，否则人会以为
 * "素材根本没更新"。
 */
export function artworkStale(root: string, scene: StoredScene): boolean {
  const exported = join(scenesDir(root), scene.id, 'tiles.png');
  if (!existsSync(exported)) return false;
  const kitDir = join(artDir(root), scene.layout.kitId);
  if (!existsSync(kitDir)) return false;
  const exportedAt = statSync(exported).mtimeMs;
  const newest = (dir: string, depth = 0): number => {
    let top = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 1) top = Math.max(top, newest(full, depth + 1));
        continue;
      }
      if (!entry.name.endsWith('.png')) continue;
      top = Math.max(top, statSync(full).mtimeMs);
    }
    return top;
  };
  return newest(kitDir) > exportedAt + 1000;
}

/** 素材换过之后重画这张场景的预览：存下来的 svg 不会自己变 */
export function rerenderScene(root: string, id: string): StoredScene | undefined {
  const scene = loadScene(root, id);
  if (!scene) return undefined;
  scene.svg = renderSceneSvg(
    scene.layout,
    renderOptions(root, scene.layout.kitId, scene.layout.buildings.map((item) => item.prefab)),
  );
  saveScene(root, scene);
  return scene;
}

/**
 * 场景库：`game/scenes/<id>/`（一个场景一个目录，里面是 spec + layout + 预览 + 引擎文件）。
 *
 * 以前场景存在 `.gamedream/studio/scenes/<id>.json`——那是"Studio 的缓存"，
 * 游戏项目看不见。现在场景是项目的一部分，`game/scenes/<id>/scene.json` 是真相，
 * `.gamedream` 只留 trace 流与评审历史。
 */
export function scenesDir(root: string): string {
  return join(root, 'game', 'scenes');
}

/** 旧位置：只用于读取与迁移，不再写入。 */
function legacySceneFile(root: string, id: string): string {
  return join(root, '.gamedream', 'studio', 'scenes', `${id}.json`);
}

/** trace 流仍然跟着 Studio 走：它是运行记录，不是游戏资产。 */
export function tracesPath(root: string): string {
  return join(root, '.gamedream', 'studio', 'traces.jsonl');
}

function sceneFile(root: string, id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`invalid scene id: ${id}`);
  return join(scenesDir(root), id, 'scene.json');
}

/** `game/scenes/index.json`：游戏/项目 agent 用它发现场景，不用去猜目录名。 */
export function writeSceneIndex(root: string): string {
  const dir = scenesDir(root);
  const scenes = listScenes(root);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'index.json');
  writeFileSync(
    file,
    `${JSON.stringify({
      scenes: scenes.map((scene) => ({
        id: scene.id,
        name: scene.name,
        createdAt: scene.createdAt,
        pass: scene.pass,
        resPath: `res://game/scenes/${scene.id}/scene.tscn`,
        dataPath: `res://game/scenes/${scene.id}/scene.json`,
      })),
    }, null, 2)}\n`,
    'utf8',
  );
  return file;
}

/**
 * 用哪个套件：显式 kitPath > 显式 kitId > **spec 里写的 kitId** > 默认欧式。
 *
 * spec.kitId 必须参与判断。以前只看 input.kitId/kitPath，于是
 * `buildScene(root, { spec: 一个 kitId=village-cn 的 spec })` 会静默用欧式套件建场景——
 * 求解器照跑、闸门照过，只是画风、尺寸、素材全错，而且没有任何报错。
 */
export function resolveKit(input: BuildSceneInput): Kit {
  if (input.kitPath) return loadKit(input.kitPath);
  if (input.kitId) {
    const builtin = findBuiltinKit(input.kitId);
    if (!builtin) throw new Error(`unknown kit: ${input.kitId}`);
    return builtin;
  }
  const fromSpec = (input.spec as { kitId?: unknown } | undefined)?.kitId;
  if (typeof fromSpec === 'string' && fromSpec.trim()) {
    const builtin = findBuiltinKit(fromSpec);
    if (!builtin) throw new Error(`unknown kit: ${fromSpec}`);
    return builtin;
  }
  return villageEuroKit;
}

/** 页面上的套件下拉：id / 名字 / 几个 prefab，够人做选择了。 */
export function sceneKits(): Array<{ id: string; name: string; style: string; prefabs: number }> {
  return builtinKits.map((kit) => ({
    id: kit.id,
    name: kit.name,
    style: kit.style,
    prefabs: kit.prefabs.length,
  }));
}

/**
 * 没选套件时按描述挑一个。
 *
 * 套件必须在跑模型之前定下来（提示词里要带 prefab 列表），所以这一步只能是关键词；
 * 挑不到的返回 undefined，调用方退回默认套件。
 */
export function autoKitId(prompt: string | undefined): string | undefined {
  if (!prompt?.trim()) return undefined;
  return pickKitForPrompt(prompt)?.id;
}

/**
 * 这个骨架适不适合这类场景。
 *
 * 用错组的 preset 必须忽略，而不是照写——`kind=arena` + `preset=highstreet`
 * 会让 arena 求解器退化成默认的 center，人以为选了却没效果。
 */
export function presetFitsKind(preset: string | undefined, kind: string): boolean {
  if (!preset) return false;
  const arena = ['center', 'twin', 'ring'];
  const town = ['grid', 'highstreet'];
  return kind === 'arena' ? arena.includes(preset) : town.includes(preset);
}

/** spec.id → 目录名。稳定、可预期：同一个场景反复构建落在同一个名字上。 */
export function stableSceneId(spec: SceneSpec): string {
  const base = spec.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return (base || 'scene').slice(0, 64);
}

/** 目录已存在时找一个不冲突的名字：`plaza` → `plaza-2` → `plaza-3`。 */
export function uniqueSceneId(root: string, base: string): string {
  if (!existsSync(join(scenesDir(root), base))) return base;
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base.slice(0, 60)}-${index}`;
    if (!existsSync(join(scenesDir(root), candidate))) return candidate;
  }
  throw new Error(`too many scenes named ${base}`);
}

function nextId(spec: SceneSpec): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `${stableSceneId(spec).slice(0, 48)}-${stamp}`.slice(0, 64);
}

/**
 * 落盘时用哪个目录名。
 *
 * 三种来源按优先级：显式 id → 稳定 id（可覆盖，否则加序号）→ 带时间戳的新目录。
 */
function chooseId(root: string, spec: SceneSpec, input: BuildSceneInput): string {
  const explicit = input.id?.trim();
  if (explicit) {
    if (!ID_PATTERN.test(explicit)) throw new Error(`invalid scene id: ${explicit}`);
    if (!input.overwrite && existsSync(join(scenesDir(root), explicit))) {
      throw new Error(`scene already exists: ${explicit} (pass --replace to overwrite)`);
    }
    return explicit;
  }
  if (!input.stableId) return nextId(spec);
  const base = stableSceneId(spec);
  return input.overwrite ? base : uniqueSceneId(root, base);
}

/** 读全量场景记录（不经过摘要裁剪）。insights 与 listScenes 都走这里。 */
export function readStoredScenes(root: string): StoredScene[] {
  const dir = scenesDir(root);
  if (!existsSync(dir)) return [];
  const scenes: StoredScene[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // 老数据是 <id>.json 平铺，新数据是 <id>/scene.json；两种都读，迁移时不丢东西
    const file = entry.isDirectory()
      ? join(dir, entry.name, 'scene.json')
      : entry.name.endsWith('.json') && entry.name !== 'index.json'
        ? join(dir, entry.name)
        : null;
    if (!file || !existsSync(file)) continue;
    try {
      scenes.push(JSON.parse(readFileSync(file, 'utf8')) as StoredScene);
    } catch {
      // 坏文件跳过：一个手改坏了的 json 不该让整个列表/看板空掉
    }
  }
  return scenes.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export function listScenes(root: string): SceneSummary[] {
  return readStoredScenes(root).map((scene) => ({
    id: scene.id,
    name: scene.name,
    createdAt: scene.createdAt,
    buildings: scene.layout.buildings.length,
    pass: scene.validation.pass,
    issues: scene.validation.issues.map((issue) => issue.code),
    unmet: scene.spec?.unmet ?? [],
    attempts: scene.attempts,
    review: scene.review,
  }));
}

export function loadScene(root: string, id: string): StoredScene | null {
  const file = sceneFile(root, id);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as StoredScene;
  // 老位置：读到就地迁到项目里，之后只维护一份
  const legacy = legacySceneFile(root, id);
  if (!existsSync(legacy)) return null;
  const scene = JSON.parse(readFileSync(legacy, 'utf8')) as StoredScene;
  saveScene(root, scene);
  return scene;
}

/** 落盘一个场景：`game/scenes/<id>/scene.json` + 预览 SVG，顺手更新索引。 */
export function saveScene(root: string, scene: StoredScene): StoredScene {
  const dir = join(scenesDir(root), scene.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(sceneFile(root, scene.id), `${JSON.stringify(scene, null, 2)}\n`, 'utf8');
  writeFileSync(join(dir, 'scene.svg'), scene.svg, 'utf8');
  return scene;
}

/**
 * 构建并落盘一个场景。有 spec 就直接求解；有 prompt 就走 agent（失败回喂重试）。
 * 每次尝试都写进 scenes/traces.jsonl —— 这就是 Studio 侧的数据集。
 */
export interface SceneBuildOutcome {
  scene: StoredScene;
  finished: boolean;
  failure?: string;
}

/**
 * 构建并落盘一个场景。有 spec 就直接求解；有 prompt 就走 agent（失败回喂重试）。
 * 每次尝试都写进 scenes/traces.jsonl —— 这就是 Studio 侧的数据集。
 * 闸门没过也照样落盘：失败的布局同样是可以评审、可以进 badcase 的样本。
 */
export async function buildScene(root: string, input: BuildSceneInput): Promise<SceneBuildOutcome> {
  const kit = resolveKit(input);
  // 先补素材，再布局：渲染时要读这些图，顺序反了场景就是"上一版素材"的样子
  ensureArtwork(root, kit, input.libraryDir ? { libraryDir: input.libraryDir } : {});
  const traceFile = input.traceFile ?? tracesPath(root);

  if (input.spec) {
    const parsed = parseSceneSpec(input.spec);
    const spec = presetFitsKind(input.preset, parsed.kind)
      ? { ...parsed, preset: input.preset as typeof parsed.preset }
      : parsed;
    const built = buildSceneWithTrace(spec, kit, { origin: 'manual' });
    appendTrace(traceFile, built.trace);
    const scene = saveScene(root, {
      id: chooseId(root, spec, input),
      name: spec.name,
      createdAt: new Date().toISOString(),
      spec,
      layout: built.layout,
      validation: built.validation,
      svg: renderSceneSvg(
        built.layout,
        renderOptions(root, kit.id, built.layout.buildings.map((building) => building.prefab)),
      ),
      traceId: built.trace.id,
      attempts: 1,
    });
    writeSceneIndex(root);
    return { scene, finished: built.validation.pass };
  }

  if (!input.prompt?.trim()) throw new Error('send either a spec or a prompt');
  // 没显式给 env 时用**项目自己的**模型设置（`<root>/.gamedream/studio/settings.json`）。
  // 这样 `dream scene build --project <root>` 不需要外面先 export 一堆密钥，
  // 也让"这个项目用哪个模型"只有一处真相。
  const env = input.env ?? studioEnv(loadStudioSettings(root, process.env));
  const provider = input.provider ?? createProvider({ kind: 'auto', env });
  const agent = await runSceneAgent({
    prompt: input.prompt,
    kit,
    provider,
    seed: input.seed,
    maxAttempts: input.attempts ?? 3,
    traceFile,
    onAttempt: (attempt) => {
      input.onAttempt?.(attempt.index, attempt.layout, attempt.validation, attempt.validation.pass);
    },
  });

  // 全是解析失败时没有可展示的布局，直接报错，别存一个空场景。
  // 注意 attempt.layout 在解析失败时是 `{ id: 'invalid' }`（连 buildings 都没有）——
  // 直接读 .buildings 会抛 TypeError，把"模型没按要求输出"变成看不懂的崩栈。
  const usable = agent.attempts.find((attempt) => (attempt.layout?.buildings?.length ?? 0) > 0)
    ?? agent.attempts[agent.attempts.length - 1];
  if (!usable || usable.spec.id === 'invalid') {
    throw new Error(agent.failure ?? 'the model did not return a usable SceneSpec');
  }

  // 页面选了骨架就按它重解一次：spec 是模型的、结构是人的，两者分开
  const overridePreset = presetFitsKind(input.preset, usable.spec.kind) && usable.spec.preset !== input.preset;
  const finalSpec = overridePreset && input.preset
    ? { ...usable.spec, preset: input.preset }
    : usable.spec;
  const rebuilt = overridePreset
    ? buildSceneWithTrace(finalSpec, kit, { origin: 'manual' })
    : undefined;
  if (rebuilt) appendTrace(traceFile, rebuilt.trace);
  const finalLayout = rebuilt?.layout ?? agent.layout;
  const finalValidation = rebuilt?.validation ?? agent.validation;

  const scene = saveScene(root, {
    id: chooseId(root, finalSpec, input),
    name: finalSpec.name,
    createdAt: new Date().toISOString(),
    spec: finalSpec,
    layout: finalLayout,
    validation: finalValidation,
    svg: renderSceneSvg(
      finalLayout,
      renderOptions(root, kit.id, finalLayout.buildings.map((building) => building.prefab)),
    ),
    traceId: agent.traces[agent.traces.length - 1]?.id ?? 'unknown',
    attempts: agent.attempts.length,
  });
  writeSceneIndex(root);
  return { scene, finished: rebuilt ? rebuilt.validation.pass : agent.finished, failure: agent.failure };
}

export interface SceneExportOutcome {
  /** 工程目录，可直接用 Godot 打开 */
  dir: string;
  files: number;
  /** 交接检查：交给地编之前该看的几条 */
  handoff: Array<{ id: string; label: string; pass: boolean; detail: string }>;
  /** 落盘的文件（绝对路径），含 scene.json / scene.svg */
  list: string[];
  summary: Record<string, unknown>;
}

/**
 * 场景在项目里的位置：`game/scenes/<id>/`。
 *
 * 以前导出到 `.gamedream/studio/exports/<id>`，那是个**独立 Godot 工程**——
 * 场景搭得再好也只是"另开一个工程看"，游戏本体根本用不上。现在场景是项目的一部分：
 * 同一个 tscn 走 `res://game/scenes/<id>/scene.tscn`，游戏可以 preload。
 */
export function scenesOutDir(root: string): string {
  return join(root, 'game', 'scenes');
}

/**
 * 工程根缺 `project.godot` 时补一份（空目录试用、或这个项目还不是 Godot 工程）。
 *
 * 只补根，不补场景目录：以前 writeProject 把文件写进了 `game/scenes/<id>/`，
 * 等于在场景里塞了个假工程，Godot 打开那个目录看到的是"一个没有场景的工程"。
 */
function ensureGodotProject(root: string, name: string, mainScene: string): void {
  const file = join(root, 'project.godot');
  if (existsSync(file)) return;
  mkdirSync(root, { recursive: true });
  writeFileSync(
    file,
    [
      'config_version=5',
      '',
      '[application]',
      `config/name="${name.replace(/"/g, '')}"`,
      `run/main_scene="${mainScene}"`,
      'config/features=PackedStringArray("4.4", "GL Compatibility")',
      '',
      '[rendering]',
      'renderer/rendering_method="gl_compatibility"',
      'renderer/rendering_method.mobile="gl_compatibility"',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * 把已保存的场景导出成一个可编辑的引擎工程。
 *
 * 产物不是一个"截图式的成品"，而是能继续做下去的东西：地面是 TileMapLayer
 * （可逐格刷改），建筑是 prefabs/*.tscn 的实例（改一次全图生效），
 * 再加上碰撞、正门标记、导航网格与边界墙。
 *
 * 这个函数是项目能力的一部分：CLI 的 `dream scene build`、Studio 的导出按钮、
 * 以后 agent 的工具调用，走的都是同一个导出器。
 */
/**
 * 清掉上一次导出留下的产物，只清"这个导出器写的"那些。
 *
 * 不清的话，prefab 集合缩小（换了 kit、建筑变少）之后旧 prefab 会一直躺在目录里，
 * 游戏侧或 agent 照着目录 preload 就会拿到一个已经不存在的建筑。
 * `scene.json` / `scene.svg` 不动：它们是场景数据，由 saveScene 维护。
 */
function cleanGenerated(dir: string): void {
  for (const entry of ['prefabs', 'art']) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
  for (const file of ['scene.tscn', 'tiles.png', 'tiles.tres', 'light.png', 'layout.json', 'scene_check.gd', 'scene_check.gd.uid']) {
    rmSync(join(dir, file), { force: true });
  }
}

export function exportScene(
  root: string,
  id: string,
  options: { artStyle?: 'tile' | 'billboard'; artDir?: string } = {},
): SceneExportOutcome {
  const scene = loadScene(root, id);
  if (!scene) throw new Error(`scene not found: ${id}`);
  const dir = join(scenesOutDir(root), id);
  mkdirSync(dir, { recursive: true });
  cleanGenerated(dir);
  const result = exportGodotScene(scene.layout, dir, {
    artDir: options.artDir ?? artDir(root),
    artStyle: options.artStyle ?? 'billboard',
    // 场景存的是 kitId，导出时要拿回 kit 才知道 prefab 上挂了哪些节点
    kit: findBuiltinKit(scene.spec.kitId) ?? villageEuroKit,
    // 嵌进项目：资源前缀是 game/scenes/<id>，平铺摆放
    resRoot: `game/scenes/${id}`,
    flat: true,
    // 场景目录里不写 project.godot——工程根才有资格有它
    writeProject: false,
  });
  ensureGodotProject(root, scene.name, `res://game/scenes/${id}/scene.tscn`);
  writeSceneIndex(root);
  const integration = sceneIntegration(root, id);
  return {
    dir,
    files: result.files.length,
    handoff: [
      ...result.handoff,
      {
        id: 'integrated',
        label: '游戏里真的加载了这张图',
        pass: integration.integrated,
        detail: integration.integrated
          ? `项目里有 ${integration.references.length} 处引用`
          : '还没接入：项目代码里没有引用 game/scenes/' + id + '（导出了文件 ≠ 游戏会用）',
      },
    ],
    list: [
      join(dir, 'scene.json'),
      join(dir, 'scene.svg'),
      ...result.files.map((file) => join(dir, file)),
    ],
    summary: result.summary,
  };
}

/**
 * 这张场景有没有被项目真的加载。
 *
 * 导出只保证"文件在 game/scenes/<id>/ 里"，不等于"游戏里用上了"。之前就是要人
 * 自己去翻一遍代码才发现：五张图建好了、导出了，`survivor.gd` 还在用调色板画地面 ——
 * 于是"换地图"只换了颜色。
 *
 * 扫的范围只到 game/ 与 modules/ 里的文本文件，跳过场景自己那个目录。
 */
export function sceneIntegration(root: string, id: string): { integrated: boolean; references: string[] } {
  const needle = `game/scenes/${id}`;
  /**
   * 整个 `game/scenes/` 都要跳过：目录里的 README、index.json 都写着
   * `res://game/scenes/<id>/scene.tscn`，那是**产物自己的自述**，不是"游戏在用"。
   * 只在项目代码（modules/、game/ 下其余脚本）里找引用才算数。
   */
  const skipped = join('game', 'scenes');
  const hits: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.godot' || entry.name === '.git' || entry.name === 'imported') continue;
        if (full.endsWith(skipped)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!/\.(gd|tscn|tres|json|godot|cfg)$/.test(entry.name)) continue;
      try {
        if (statSync(full).size > 2 * 1024 * 1024) continue;
        if (readFileSync(full, 'utf8').includes(needle)) hits.push(full);
      } catch {
        // 读不了就当没引用
      }
    }
  };
  for (const top of ['game', 'modules']) {
    const dir = join(root, top);
    if (existsSync(dir)) walk(dir, 0);
  }
  return { integrated: hits.length > 0, references: hits };
}

/**
 * 生成一条"把这张场景接进游戏"的需求文本。
 *
 * 工具链不该替项目改游戏代码——那是项目自己的活。能做的把该说的说清楚：
 * 加载哪张、怎么缩放、出生点在哪、哪些东西不能重复叠、要打什么标记。
 */
export function sceneAttachPrompt(root: string, id: string): { title: string; prompt: string } {
  const scene = loadScene(root, id);
  if (!scene) throw new Error(`scene not found: ${id}`);
  const { layout } = scene;
  const world = { width: layout.bounds.width * layout.tileSize, height: layout.bounds.height * layout.tileSize };
  const spawn = layout.anchors.find((anchor) => anchor.kind === 'spawn');
  // 同一个项目里通常不止一张图：把兄弟场景也列出来，agent 才不会只接一张
  const siblings = listScenes(root)
    .filter((item) => item.id !== id)
    .slice(0, 8)
    .map((item) => {
      const other = loadScene(root, item.id);
      const size = other
        ? `${other.layout.bounds.width}×${other.layout.bounds.height} 格 / ${other.layout.bounds.width * other.layout.tileSize}×${other.layout.bounds.height * other.layout.tileSize}px`
        : '尺寸未知';
      return `- ${item.name}：res://game/scenes/${item.id}/scene.tscn（${size}）`;
    });

  const markers = [
    `GAMEDREAM_ARENA_SCENE ${id}`,
    'GAMEDREAM_ARENA_BOUNDS <w>x<h>   场景世界尺寸（像素）',
    'GAMEDREAM_ARENA_SPAWN <x>,<y>    换图后的出生点（像素）',
    `GAMEDREAM_ARENA_SWITCH ${id}     切到这张图时`,
  ];
  return {
    title: `把场景「${scene.name}」接进游戏`,
    prompt: [
      `把这张场景接进游戏的战斗流程：现在换地图只是换一层颜色，没有加载真实关卡。`,
      ``,
      `场景：${scene.name}`,
      `- 入口：res://game/scenes/${id}/scene.tscn（不要修改这个目录里的任何文件，它是地编资产）`,
      `- 尺寸：${layout.bounds.width}×${layout.bounds.height} 格，格子 ${layout.tileSize}px，世界 ${world.width}×${world.height}px`,
      `- 出生点：layout.anchors 里 kind=spawn 的格子 ${spawn ? `(${spawn.at[0]}, ${spawn.at[1]})` : '（没有，用地图中心）'}`,
      ``,
      `要求：`,
      `1. 进入这张地图时实例化上面那个场景作为场地，替换现在"一张地面贴图 + 全屏色罩"的做法。`,
      `2. 场地铺满可视区域：scale = max(视口宽 / 世界宽, 视口高 / 世界高) 并居中；或者改为 Camera2D 跟随玩家并把镜头限制在场景世界尺寸内。`,
      `3. 出生点用它自己的 spawn（换算成像素），并夹进玩家可活动的范围内。`,
      `4. 关掉整屏色罩（alpha ≤ 0.05）；雾/色调只能当氛围，不能靠它区分地图。`,
      `5. 关卡自带建筑与道具，不要再叠一套程序摆件；原来那套程序地表要隐藏，否则边缘会露出旧图。`,
      `6. 保留原有 HUD、升级、技能、Boss 阶段、胜负判定，以及所有既有标记。`,
      ``,
      `必须真的打印这些标记（无头可查）：`,
      ...markers.map((line) => `- ${line}`),
      ``,
      ...(siblings.length > 0
        ? [
            ``,
            `项目里还有这些同类场景，切图时按同样的方式加载（不要只接一张）：`,
            ...siblings,
          ]
        : []),
      ``,
      `验收：check_script 无错；run_game 能跑通并命中上面的标记；原有标记一个都不少。`,
    ].join(String.fromCharCode(10)),
  };
}

/** 门前那一格：面朝方向的边中点，往外一格（和求解器生成的入口一致） */
function entranceFor(rect: { x: number; y: number; w: number; h: number }, facing: number): [number, number] {
  const midX = rect.x + Math.floor(rect.w / 2);
  const midY = rect.y + Math.floor(rect.h / 2);
  if (facing === 0) return [midX, rect.y - 1];
  if (facing === 1) return [rect.x + rect.w, midY];
  if (facing === 2) return [midX, rect.y + rect.h];
  return [rect.x - 1, midY];
}

const overlaps = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export type SceneEdit =
  | { op: 'move'; buildingId: string; x: number; y: number }
  | { op: 'face'; buildingId: string; facing: number };

/**
 * 人手动改布局：挪一栋房子、转一个门。
 *
 * 只做几何校验，**不重跑导航**：`walkable`/`reachable` 是求解时的栅格产物，
 * 从持久化的 layout 反推容易得出比真实更乐观的结论。所以这里只挡"明显不对"
 * （出界、压住别的房子、压住城墙/崖壁、压到水里），并把 `edited` 记下来——
 * 界面据此显示"校验已过期"，而不是继续挂着一个绿点。
 */
export function editScene(root: string, id: string, edit: SceneEdit): StoredScene {
  const scene = loadScene(root, id);
  if (!scene) throw new Error(`scene not found: ${id}`);
  const layout = scene.layout;
  const building = layout.buildings.find((item) => item.id === edit.buildingId);
  if (!building) throw new Error(`building not found: ${edit.buildingId}`);
  const now = new Date().toISOString();
  let summary: string;

  if (edit.op === 'move') {
    const x = Math.round(edit.x);
    const y = Math.round(edit.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('目标格子无效');
    const rect = { x, y, w: building.rect.w, h: building.rect.h };
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.w > layout.bounds.width || rect.y + rect.h > layout.bounds.height) {
      throw new Error(`超出边界：地图 ${layout.bounds.width}×${layout.bounds.height}`);
    }
    const clash = layout.buildings.find((item) => item.id !== building.id && overlaps(rect, item.rect));
    if (clash) throw new Error(`和 ${clash.id} 重叠`);
    const blocker = [...layout.walls, ...layout.cliffs, ...layout.ramps]
      .find((item) => overlaps(rect, item.rect));
    if (blocker) throw new Error(`压住了 ${blocker.id}`);
    const water = layout.lots.find((lot) => lot.kind === 'water' && overlaps(rect, lot.rect));
    if (water) throw new Error('这里是水面');

    summary = `move ${building.id} ${building.rect.x},${building.rect.y} → ${rect.x},${rect.y}`;
    building.rect = rect;
  } else {
    const facing = Math.round(edit.facing);
    if (!Number.isFinite(facing) || facing < 0 || facing > 3) throw new Error('朝向只能是 0–3（北/东/南/西）');
    summary = `face ${building.id} ${building.facing} → ${facing}`;
    building.facing = facing;
  }

  // 入口跟着房子走：门开在哪面、房子在哪，门前那一格就定了
  building.entrance = entranceFor(building.rect, building.facing);
  for (const interaction of layout.interactions) {
    if (interaction.building !== building.id) continue;
    interaction.at = [building.entrance[0], building.entrance[1]];
  }

  /**
   * 改完立刻重跑闸门（栅格从 layout 反推，见 scene 包的 revalidate）。
   *
   * 只拦"新增的走不到"：本来就有的问题不该让这次编辑背锅，而"把谁的门堵死"
   * 是最典型的人为失误——允许它落盘，等于让人手动把场景改坏还看不出来。
   */
  const next = revalidateLayout(layout, scene.spec);
  const REACH_CODES = new Set(['blocked-entrance', 'unreachable', 'interaction-blocked']);
  const before = new Set(scene.validation.issues.map((issue) => issue.code));
  const introduced = next.issues.filter((issue) => REACH_CODES.has(issue.code) && !before.has(issue.code));
  if (introduced.length > 0) {
    throw new Error(
      `这一步会让门走不到：${introduced.map((issue) => issue.detail).join(' / ')}（换个位置再试）`,
    );
  }

  scene.svg = renderSceneSvg(
    layout,
    renderOptions(root, layout.kitId, layout.buildings.map((item) => item.prefab)),
  );
  scene.validation = next;
  scene.edited = { at: now, ops: (scene.edited?.ops ?? 0) + 1 };
  saveScene(root, scene);

  // 人的改动也要进 trace：这是"人觉得求解结果哪里不对"的样本
  appendTrace(tracesPath(root), {
    schema: 1,
    id: `${scene.id}-edit-${Date.now().toString(36)}`,
    createdAt: now,
    origin: 'human-edit',
    spec: scene.spec,
    kit: { id: layout.kitId, hash: 'human-edit' },
    steps: [{ at: now, phase: 'revise', summary, data: edit as unknown as Record<string, unknown> }],
    // 重跑过的闸门结果：人改完之后的真实状态
    validation: next,
    output: {
      layoutHash: hashLayout(layout),
      buildings: layout.buildings.length,
      props: layout.props.length,
      lots: layout.lots.length,
    },
    durationMs: 0,
  });
  return scene;
}

export function reviewScene(
  root: string,
  id: string,
  review: { verdict: SceneReview['verdict']; score?: number; notes?: string },
): StoredScene {
  const scene = loadScene(root, id);
  if (!scene) throw new Error(`scene not found: ${id}`);
  scene.review = {
    verdict: review.verdict,
    score: review.score,
    notes: review.notes,
    at: new Date().toISOString(),
  };
  saveScene(root, scene);
  // 评审结果同时追加到 trace 流：训练数据里就是偏好标签
  appendTrace(tracesPath(root), {
    schema: 1,
    id: `${scene.traceId}-review`,
    createdAt: new Date().toISOString(),
    origin: 'manual',
    spec: scene.spec,
    kit: { id: scene.spec.kitId, hash: 'review' },
    steps: [{ at: new Date().toISOString(), phase: 'revise', summary: `human review: ${review.verdict}` }],
    validation: scene.validation,
    output: {
      layoutHash: scene.traceId,
      buildings: scene.layout.buildings.length,
      props: scene.layout.props.length,
      lots: scene.layout.lots.length,
    },
    durationMs: 0,
    review: { verdict: review.verdict, score: review.score, notes: review.notes },
  });
  return scene;
}

export interface EngineSceneSummary {
  path: string;
  name: string;
  modifiedAt: string;
  /** 场景目录（相对 root），格子、图集都在这个目录下 */
  dir: string;
  /**
   * 导出时写的 `tilemap.json` 摘要。有它页面才能把同一条格子画出来，
   * 没有就只说明"这是个引擎场景"，别假装能预览。
   */
  tilemap: { width: number; height: number; tiles: number; atlas: string } | null;
}

/** 引擎场景的叠加层：地面是瓦片，建筑/道具/锚点只在 layout.json 里。 */
export interface EngineOverlay {
  buildings: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    prefab: string;
    color: string;
    floors: number;
    /** 导出时写进 art/<prefab>.png 的立绘地址；没有就是 null（页面退回色块） */
    artUrl?: string | null;
  }>;
  props: Array<{ x: number; y: number; type: string }>;
  anchors: Array<{ x: number; y: number; kind: string }>;
  gates: Array<{ x: number; y: number; width: number; facing: number }>;
  /** 道具图集地址（2×2 格一张）；没有就是 null */
  propsUrl?: string | null;
}

/**
 * 读 `layout.json` 里的建筑/道具/锚点。
 *
 * 只有地面进了 tilemap.json（那是瓦片层），房子是 prefab 实例、道具是 Sprite，
 * 都不在瓦片里。页面只画格子的话，演武场看起来就是一块空地——人会以为没摆东西。
 */
export function readEngineOverlay(root: string, scenePath: string): EngineOverlay | null {
  const dir = scenePath.includes('/') ? scenePath.slice(0, scenePath.lastIndexOf('/')) : '';
  const base = dir ? join(root, dir) : root;
  try {
    const layout = JSON.parse(readFileSync(join(base, 'layout.json'), 'utf8')) as {
      buildings?: Array<{ rect: { x: number; y: number; w: number; h: number }; prefab: string; color?: string; floors?: number }>;
      props?: Array<{ at: [number, number]; type: string }>;
      anchors?: Array<{ at: [number, number]; kind: string }>;
      gates?: Array<{ at: [number, number]; width: number; facing: number }>;
    };
    return {
      buildings: (layout.buildings ?? []).map((building) => ({
        x: building.rect.x,
        y: building.rect.y,
        w: building.rect.w,
        h: building.rect.h,
        prefab: building.prefab,
        color: building.color ?? '#c8a06a',
        floors: building.floors ?? 1,
      })),
      props: (layout.props ?? []).map((prop) => ({ x: prop.at[0], y: prop.at[1], type: prop.type })),
      anchors: (layout.anchors ?? []).map((anchor) => ({ x: anchor.at[0], y: anchor.at[1], kind: anchor.kind })),
      gates: (layout.gates ?? []).map((gate) => ({ x: gate.at[0], y: gate.at[1], width: gate.width, facing: gate.facing })),
    };
  } catch {
    return null;
  }
}
export interface EngineTilemap {
  schema: number;
  tileSize: number;
  atlas: string;
  totalTiles: number;
  start: Record<string, number>;
  variants: Record<string, number>;
  layers: Array<{ name: string; cells: Array<{ x: number; y: number; atlas: number }> }>;
  counts: Record<string, number>;
  /** 从格子推出来的尺寸（tilemap.json 里只存 cells，不存宽高） */
  width: number;
  height: number;
  tiles: number;
}

/**
 * 读一个引擎场景的格子。`scenePath` 是相对 root 的 `.tscn` 路径。
 * 目录里没有 `tilemap.json`（老导出、手写场景）时返回 null——页面据此退回文字列表。
 */
export function readEngineTilemap(
  root: string,
  scenePath: string,
): { tilemap: EngineTilemap; atlas: string; dir: string } | null {
  const dir = scenePath.includes('/') ? scenePath.slice(0, scenePath.lastIndexOf('/')) : '';
  const base = dir ? join(root, dir) : root;
  const file = join(base, 'tilemap.json');
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as EngineTilemap;
    if (!raw?.layers?.length || !raw.tileSize) return null;
    const width = raw.layers[0].cells.reduce((max, cell) => Math.max(max, cell.x), 0) + 1;
    const height = raw.layers[0].cells.reduce((max, cell) => Math.max(max, cell.y), 0) + 1;
    return {
      tilemap: { ...raw, width, height, tiles: raw.layers[0].cells.length },
      atlas: join(base, raw.atlas || 'tiles.png'),
      dir,
    };
  } catch {
    return null;
  }
}

/**
 * 工程里真正被引擎加载的场景文件。
 *
 * 和上面那些 SceneSpec 场景不是一回事：那些是场景求解器的产物，这里是引擎自己的
 * `.tscn`。用 `dream request run` 做出来的游戏只有后者，场景页不能因此显示成一个空壳。
 */
export function listEngineScenes(root: string, limit = 24): EngineSceneSummary[] {
  const found: EngineSceneSummary[] = [];
  const skip = new Set(['.godot', '.git', 'node_modules', '.gamedream', 'build', 'prefabs']);
  const walk = (dir: string, depth: number): void => {
    if (found.length >= limit || depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.name.endsWith('.tscn')) continue;
      let modifiedAt = '';
      try {
        modifiedAt = statSync(full).mtime.toISOString();
      } catch {
        modifiedAt = '';
      }
      const rel = relative(root, full).split(sep).join('/');
      const grid = readEngineTilemap(root, rel);
      const sceneDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      // 导出器把场景存成 `<id>/scene.tscn`：列表里写 "scene" 会有一堆同名项，
      // 用目录名（arena-field）才认得出是哪个场景。
      const base = entry.name.replace(/\.tscn$/, '');
      const dirName = sceneDir.includes('/') ? sceneDir.slice(sceneDir.lastIndexOf('/') + 1) : sceneDir;
      found.push({
        path: rel,
        name: base === 'scene' && dirName ? dirName : base,
        modifiedAt,
        dir: sceneDir,
        tilemap: grid
          ? { width: grid.tilemap.width, height: grid.tilemap.height, tiles: grid.tilemap.tiles, atlas: grid.tilemap.atlas }
          : null,
      });
    }
  };
  walk(root, 0);
  return found.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
}
