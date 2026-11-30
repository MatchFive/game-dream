import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  buildArtIndex,
  createOpenAIDescriber,
  decodePngImage,
  importTiles,
  mergePicks,
  pickTerrain,
  type TilePicks,
  type Terrain,
  findSprites,
  indexStats,
  mergeIndexes,
  pickPrefabArt,
  pickPropArt,
  readIndex,
  writeIndex,
  writePrefabArt,
  writePropArt,
  type ArtIndex,
  type ArtQuery,
  type IndexedSprite,
  type SpriteLabel,
} from '@gamedream/scene';
import {
  allowKindsForPrefab,
  describeTiles,
  findBuiltinKit,
  TERRAINS,
  formatArtReport,
  inspectKitArt,
  PROP_KINDS,
  readPrefabPicks,
} from '@gamedream/scene';

/** 有 workspace 时把 Studio 设置里的模型配置合进 env（设置优先）。 */
async function withStudioEnv(
  workspace: string | undefined,
  base: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  if (!workspace) return base;
  const { loadStudioSettings, studioEnv } = await import('@gamedream/studio');
  const settings = loadStudioSettings(resolve(workspace), base);
  return { ...base, ...studioEnv(settings) };
}

export interface SceneAssetsIndexOptions {
  source: string;
  outPath: string;
  /** 只处理这几张图集 */
  only?: string[];
  limit?: number;
  batch?: number;
  /** 从哪个套件取 prefab id（模型的建议必须落在这个集合里） */
  kitId?: string;
  /** 读这个工作区的 settings.json 拿模型配置 */
  workspace?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  onProgress?: (event: { sheet: string; done: number; total: number; batch: number; batches: number }) => void;
  /** 只索引文件名含这些词的图集（逗号分隔） */
  match?: string;
}

export interface SceneAssetsIndexResult {
  index: ArtIndex;
  file: string;
  stats: ReturnType<typeof indexStats>;
  /** 这次新索引的图集数 */
  added: number;
  /** 因为已经在文件里而跳过的图集数（断点续跑） */
  skipped: number;
  /** 这次没有任何新增，索引文件保持原样（没被清空） */
  unchanged?: boolean;
}

/**
 * 让视觉模型"看一遍"素材库，产出可查询的索引。
 *
 * 这一步的价值不在切图（切图是确定性的算法），在于**给每块图一个人能懂的语义**：
 * 模型把 96×96 的一块图认成"两层酒楼（红灯笼）"，之后设计器/agent 就能按语义检索，
 * 而不是让人翻 2 万张图找"哪个能当酒馆"。
 */
export async function sceneAssetsIndexCommand(
  options: SceneAssetsIndexOptions,
): Promise<SceneAssetsIndexResult> {
  const env = await withStudioEnv(options.workspace, options.env ?? process.env);
  const apiKey = options.apiKey ?? env.OPENAI_API_KEY;
  const baseUrl = options.baseUrl ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  const model = options.model ?? env.GAMEDREAM_VISION_MODEL ?? env.GAMEDREAM_MODEL;
  if (!apiKey || !model) {
    throw new Error('vision model not configured: set OPENAI_API_KEY and GAMEDREAM_VISION_MODEL (or --workspace <project>)');
  }
  const kit = options.kitId ? findBuiltinKit(options.kitId) : undefined;
  if (options.kitId && !kit) throw new Error(`unknown kit: ${options.kitId}`);

  const describer = createOpenAIDescriber({
    apiKey,
    baseUrl,
    model,
    fetchImpl: options.fetchImpl,
  });
  const outPath = resolve(options.outPath);
  // 断点续跑：`--out` 已经有索引用它当起点，跳过已索引的图集。
  // 一张图集要 3–6 分钟，200 多张就是两小时——不允许中断的话，没人敢开这个任务
  // （这正是 216 张只跑了 4 张的原因）。
  const previous = existsSync(outPath) ? readIndex(outPath) : undefined;
  if (previous && resolve(previous.source) !== resolve(options.source)) {
    throw new Error(
      `index file was built from another library: ${previous.source}\n`
      + 'point --out somewhere else, or delete it to start over',
    );
  }
  const done = new Set(previous?.sheets.map((sheet) => sheet.file) ?? []);
  const index = await buildArtIndex({
    source: resolve(options.source),
    files: options.only,
    limit: options.limit,
    batch: options.batch,
    describer,
    prefabs: kit?.prefabs.map((prefab) => prefab.id) ?? [],
    skip: [...done],
    match: options.match,
    onProgress: options.onProgress,
  });
  // 一张都没索引到就**不写**：`--match` 打错字、`--limit 0`、或者本来就跑完了，
  // 都不该把已有的索引清空。这个坑很隐蔽——写完才发现素材库空了。
  if (index.sheets.length === 0 && previous) {
    return {
      index: previous,
      file: outPath,
      stats: indexStats(previous),
      added: 0,
      skipped: done.size,
      unchanged: true,
    };
  }
  // 合并：旧的在前面，新的接上去。同一张图集以新结果为准。
  const merged = mergeIndexes(previous, index);
  const file = writeIndex(outPath, merged);
  return {
    index: merged,
    file,
    stats: indexStats(merged),
    /** 这次新索引了几张、跳过几张 */
    added: index.sheets.length,
    skipped: done.size,
  };
}

/**
 * 找一张"够代表这套美术"的参考图。
 *
 * 取面积最大的那张 prefab 立绘：它通常是最复杂的建筑，色调也最有代表性。
 * 没有就返回 undefined——宁可只靠文字风格，也不要拿一张占位色块当参考。
 */
function largestPrefabArt(artDir: string, kitId: string) {
  const dir = join(artDir, kitId);
  if (!existsSync(dir)) return undefined;
  let best: { file: string; area: number } | undefined;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.png')) continue;
    const png = decodePngImage(readFileSync(join(dir, file)));
    const area = png.width * png.height;
    if (!best || area > best.area) best = { file, area };
  }
  return best ? decodePngImage(readFileSync(join(dir, best.file))) : undefined;
}

export interface SceneAssetsTerrainOptions {
  /** A 层图块目录（规整网格的图集） */
  source: string;
  /** 素材落点 `<project>/.gamedream/studio/art` */
  artDir: string;
  kitId: string;
  /** 只挑这几种地形 */
  terrains?: Terrain[];
  cellSize?: number;
  tileSize?: number;
  /** 只处理这几张图集 */
  only?: string[];
  limit?: number;
  workspace?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  concurrency?: number;
  onProgress?: (event: { file: string; done: number; total: number; picks: number }) => void;
}

export interface SceneAssetsTerrainResult {
  /** agent 挑出来的选取表（已落盘，可复现） */
  picksFile: string;
  picks: TilePicks;
  chosen: Awaited<ReturnType<typeof pickTerrain>>['chosen'];
  imported: ReturnType<typeof importTiles>;
  /** 模型批次失败数（重试后仍失败），>0 说明这次挑得不全 */
  failedBatches: number;
}

/**
 * 地形瓦片也交给 agent 挑，而不是写死坐标。
 *
 * A 层图集是 8×6 的网格，一格里可能是草地、下一格是同色的墙纸；写死 `cell: [4,1]`
 * 等于把"哪一格是青砖铺地"写进代码——那是素材划分的决策，属于项目 agent。
 * 这里让视觉模型按地形语义挑，我们只保留"格子 → 可平铺 32×32 窗口"的格式知识。
 */
export async function sceneAssetsTerrainCommand(
  options: SceneAssetsTerrainOptions,
): Promise<SceneAssetsTerrainResult> {
  const env = await withStudioEnv(options.workspace, options.env ?? process.env);
  const apiKey = options.apiKey ?? env.OPENAI_API_KEY;
  const baseUrl = options.baseUrl ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  const model = options.model ?? env.GAMEDREAM_VISION_MODEL ?? env.GAMEDREAM_MODEL;
  if (!apiKey || !model) {
    throw new Error('vision model not configured: set OPENAI_API_KEY and GAMEDREAM_VISION_MODEL (or --workspace <project>)');
  }
  const root = resolve(options.source);
  if (!existsSync(root)) throw new Error(`tileset dir not found: ${root}`);
  const files = (options.only && options.only.length > 0
    ? options.only
    : readdirSync(root).filter((file) => file.endsWith('.png')).sort()
  ).slice(0, options.limit ?? 99);

  const kit = findBuiltinKit(options.kitId);
  if (!kit) throw new Error(`unknown kit: ${options.kitId}`);
  // 参考图：这套 kit 已导入的最大一张建筑立绘（没有就只靠文本描述）
  const reference = largestPrefabArt(resolve(options.artDir), options.kitId);
  const sheets = files.map((file) => ({
    file,
    png: decodePngImage(readFileSync(join(root, file))),
  }));
  const picked = await pickTerrain({
    sheets,
    describer: createOpenAIDescriber({ apiKey, baseUrl, model, fetchImpl: options.fetchImpl }),
    terrains: options.terrains,
    cellSize: options.cellSize,
    tileSize: options.tileSize,
    kitId: options.kitId,
    // 风格来自 kit：古镇套件不该挑到现代柏油路
    style: kit.style,
    reference,
    concurrency: options.concurrency,
    onProgress: (event) => options.onProgress?.({
      file: event.file,
      done: event.done,
      total: event.total,
      picks: event.picks.length,
    }),
  });

  // 选取表落盘：它是"agent 这一次的决定"，要能复现、能 diff。
  // **合并**而不是覆盖：`--key plaza` 只挑了石板，覆盖写会把 ground/road 的记录抹掉，
  // 之后就再也没法用 `scene tiles import --picks` 复现整套地形（只能重花钱跑模型）。
  const picksFile = picksPath(options.artDir, 'terrain', options.kitId);
  mkdirSync(dirname(picksFile), { recursive: true });
  const previous = readPicksFile<TilePicks>(
    picksFile,
    join(dirname(resolve(options.artDir)), 'terrain-picks.json'),
    options.kitId,
  );
  const merged = mergePicks(previous, picked.picks);
  writeFileSync(picksFile, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');

  const imported = importTiles({
    source: root,
    artDir: resolve(options.artDir),
    picks: picked.picks,
    tileSize: options.tileSize,
  });
  // 有批次失败就说出来：少了某个地形却不吭声，会被当成"这套素材本来就没有"
  return {
    picksFile,
    picks: picked.picks,
    chosen: picked.chosen,
    imported,
    failedBatches: picked.failedBatches,
  };
}

export interface SceneAssetsFindOptions {
  indexPath: string;
  query: ArtQuery;
}

export function sceneAssetsFindCommand(options: SceneAssetsFindOptions): {
  sprites: IndexedSprite[];
  index: ArtIndex;
} {
  const index = readIndex(resolve(options.indexPath));
  return { sprites: findSprites(index, options.query), index };
}

export interface SceneAssetsApplyOptions {
  indexPath: string;
  /** 素材库根，用来回读原图 */
  source: string;
  artDir: string;
  kitId: string;
}

/**
 * 按索引里的模型建议，把每个 prefab 的立绘写进美术目录。
 *
 * 只写模型明确归到该 prefab 的（`kind=building` + prefab 命中），挑不到就空着——
 * 缺美术会立刻被发现，配错美术会在"这栋楼怎么长得像庙"上浪费一整轮。
 */
export function sceneAssetsApplyCommand(options: SceneAssetsApplyOptions): {
  picks: ReturnType<typeof pickPrefabArt>;
  files: string[];
  missing: string[];
  /** 选取表落盘位置（可复现、供 verify 读取） */
  picksFile: string;
} {
  const indexPath = resolve(options.indexPath);
  if (!existsSync(indexPath)) throw new Error(`art index not found: ${indexPath}`);
  const index = readIndex(indexPath);
  const kit = findBuiltinKit(options.kitId);
  if (!kit) throw new Error(`unknown kit: ${options.kitId}`);
  // 参考图：这套 kit 已导入的最大一张建筑立绘（没有就只靠文本描述）
  const reference = largestPrefabArt(resolve(options.artDir), options.kitId);
  const prefabs = kit.prefabs.map((prefab) => ({
    id: prefab.id,
    // 山门就是素材库里的"牌坊"：只认 building 的话它永远拿不到立绘
    // 能接受哪类素材由占地决定（见 allowKindsForPrefab）：房子不吃道具立绘
    allowKinds: allowKindsForPrefab(prefab),
    // 期望的宽高比：footprint 区间的中值。素材是 96×96 的方正小楼，
    // 拿它当 9 格宽的联排长屋会被拉成一条，所以形态要参与排序。
    aspect: ((prefab.footprint.minWidth + prefab.footprint.maxWidth) / 2)
      / ((prefab.footprint.minHeight + prefab.footprint.maxHeight) / 2),
  }));
  const prefabIds = prefabs.map((prefab) => prefab.id);
  const picks = pickPrefabArt(index, prefabs);
  const files = writePrefabArt({
    index,
    source: resolve(options.source),
    artDir: resolve(options.artDir),
    kitId: options.kitId,
    picks,
  });
  const picked = new Set(picks.map((pick) => pick.prefab));
  const missing = prefabIds.filter((id) => !picked.has(id));
  // 记下"谁用了哪张精灵"：和 terrain-picks 同一个理由——要能复现、能事后核对，
  // `scene assets verify` 也靠它把模型的说法摆出来。
  const picksFile = picksPath(options.artDir, 'prefab', options.kitId);
  mkdirSync(dirname(picksFile), { recursive: true });
  writeFileSync(picksFile, `${JSON.stringify({
    kitId: options.kitId,
    picks: picks.map((pick) => ({ prefab: pick.prefab, sprite: pick.sprite.id, label: pick.sprite.label })),
  }, null, 2)}\n`, 'utf8');
  return { picks, files, missing, picksFile };
}

/** 索引的文本摘要：CLI 打印用，也可直接贴进 issue。 */
export interface SceneAssetsDescribeOptions {
  artDir: string;
  kitId: string;
  /** 只补这几个地形（默认全部已有 png 的）；非法名字直接报错，不静默忽略 */
  only?: readonly string[];
  workspace?: string;
  env?: NodeJS.ProcessEnv;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (event: { terrain: Terrain; label?: string; error?: string }) => void;
}

/**
 * 给已导入的地形瓦片补标签，写进 `<art>/<kit>/tiles.json`。
 *
 * 存在的理由：picks 记录"从哪来"（可复现），但它会随 kit 覆盖、随迁移丢失——
 * 丢了之后 `verify` 的语义检查就静默跳过，报告还显示"0 个问题"。
 * 标签跟 png 放在一起，审计对象就变成产物本身，不再依赖任何上游记录。
 */
export async function sceneAssetsDescribeCommand(options: SceneAssetsDescribeOptions) {
  const env = await withStudioEnv(options.workspace, options.env ?? process.env);
  const apiKey = options.apiKey ?? env.OPENAI_API_KEY;
  const baseUrl = options.baseUrl ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  const model = options.model ?? env.GAMEDREAM_VISION_MODEL ?? env.GAMEDREAM_MODEL;
  if (!apiKey || !model) {
    throw new Error('vision model not configured: set OPENAI_API_KEY and GAMEDREAM_VISION_MODEL (or --workspace <project>)');
  }
  if (!findBuiltinKit(options.kitId)) throw new Error(`unknown kit: ${options.kitId}`);
  // 名字打错要报出来，不能悄悄少描一个地形——那样 verify 会显示"未审计"，很难联想到是 typo
  const unknown = (options.only ?? []).filter((item) => !(TERRAINS as readonly string[]).includes(item));
  if (unknown.length > 0) throw new Error(`unknown terrain: ${unknown.join(', ')}`);
  const only = options.only && options.only.length > 0
    ? (TERRAINS.filter((terrain) => options.only?.includes(terrain)))
    : undefined;
  return describeTiles({
    artDir: resolve(options.artDir),
    kitId: options.kitId,
    describer: createOpenAIDescriber({ apiKey, baseUrl, model, fetchImpl: options.fetchImpl }),
    only,
    onProgress: options.onProgress,
  });
}

export interface SceneAssetsVerifyOptions {
  artDir: string;
  kitId: string;
  /** 地形选取表，默认 `<artDir>/../terrain-picks/<kit>.json` */
  picksFile?: string;
  /** prefab 选取表，默认 `<artDir>/../prefab-picks/<kit>.json` */
  prefabPicksFile?: string;
}

/**
 * 素材体检：这套 kit 现在到底在用什么图，哪里可能"意思不对"。
 *
 * 不调模型，只读本地文件 + 选取表。存在的理由：亮度/尺寸/透明度都能被闸门挡掉，
 * 但"灰石头当水面"挡不住——只能把"选了哪张、模型当时怎么说的"摆给人看。
 */
export function sceneAssetsVerifyCommand(options: SceneAssetsVerifyOptions): {
  report: ReturnType<typeof inspectKitArt>;
  lines: string[];
} {
  const kit = findBuiltinKit(options.kitId);
  if (!kit) throw new Error(`unknown kit: ${options.kitId}`);
  const artDir = resolve(options.artDir);
  const picksFile = resolve(options.picksFile ?? picksPath(artDir, 'terrain', kit.id));
  const prefabPicksFile = resolve(options.prefabPicksFile ?? picksPath(artDir, 'prefab', kit.id));
  const picks = readPicksFile<TilePicks>(
    picksFile,
    join(dirname(artDir), 'terrain-picks.json'),
    kit.id,
  );
  const report = inspectKitArt({
    artDir,
    kit,
    picks: picks?.kitId === kit.id ? picks : undefined,
    prefabPicks: readPrefabPicks(prefabPicksFile),
  });
  return { report, lines: formatArtReport(report, kit.id) };
}

/**
 * 选取表的位置：**按 kit 分文件**。
 *
 * 以前两个 kit 共写一份 `terrain-picks.json`，后跑的那次整份覆盖前一个——
 * sect-arena 的六个地形记录就是这么没的（只剩最后一次 `--key wall` 的一条），
 * 而 `art/sect-arena/tiles/*.png` 还完好躺在那里。记录与产物脱节之后，
 * 既不能复现（不知道那张图是从哪格切的），也不能审计（verify 没标签可看）。
 */
export function picksPath(artDir: string, kind: 'terrain' | 'prefab', kitId: string): string {
  return join(dirname(resolve(artDir)), `${kind}-picks`, `${kitId}.json`);
}

/**
 * 读选取表：先看新路径（按 kit 分文件），没有再回退到旧的无 kit 单文件。
 * 旧文件只在 `kitId` 对得上时才认——那是它唯一能证明自己属于哪个 kit 的方式。
 */
function readPicksFile<T extends { kitId?: string }>(
  file: string,
  legacyFile: string,
  kitId: string,
): T | undefined {
  for (const candidate of [file, legacyFile]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as T;
      if (parsed.kitId === kitId) return parsed;
    } catch {
      // 试下一个
    }
  }
  return undefined;
}

export interface SceneAssetsPropsOptions {
  indexPath: string;
  source: string;
  artDir: string;
  kitId: string;
}

/**
 * 把索引里的"小件"挑成 7 种道具贴图，写进 `<artDir>/<kitId>/props/<kind>.png`。
 *
 * 场景里的道具一直是程序画的色块（树是个绿点）。导出器 `loadTileSource` 早就支持
 * 读 props 目录，缺的只是"从素材库挑出哪一种进哪个坑"这一步。
 * 挑不到就留空——色块顶着比配错强。
 */
export function sceneAssetsPropsCommand(options: SceneAssetsPropsOptions): {
  picks: ReturnType<typeof pickPropArt>;
  files: string[];
  missing: string[];
} {
  const indexPath = resolve(options.indexPath);
  if (!existsSync(indexPath)) throw new Error(`art index not found: ${indexPath}`);
  if (!findBuiltinKit(options.kitId)) throw new Error(`unknown kit: ${options.kitId}`);
  const index = readIndex(indexPath);
  const picks = pickPropArt(index);
  const files = writePropArt({
    index,
    source: resolve(options.source),
    artDir: resolve(options.artDir),
    kitId: options.kitId,
    picks,
  });
  const picked = new Set(picks.map((pick) => pick.kind));
  const missing = PROP_KINDS.filter((kind) => !picked.has(kind));
  return { picks, files, missing };
}

export function summarizeIndex(index: ArtIndex): string {
  const stats = indexStats(index);
  const kinds = Object.entries(stats.byKind)
    .sort((a, b) => b[1] - a[1])
    .map(([kind, count]) => `${kind} ${count}`)
    .join(' · ');
  const prefabs = Object.entries(stats.prefabs)
    .sort((a, b) => b[1] - a[1])
    .map(([prefab, count]) => `${prefab} ${count}`)
    .join(' · ');
  return [
    `sheets ${stats.sheets} · sprites ${stats.sprites} · labelled ${stats.labelled} (${index.model})`,
    `kinds: ${kinds || '(none)'}`,
    `prefabs: ${prefabs || '(none)'}`,
  ].join('\n');
}

export function readIndexFile(path: string): ArtIndex {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as ArtIndex;
}
