import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  contactSheet,
  cropSprite,
  decodePngImage,
  encodePngImage,
  sliceSheet,
  type Png,
  type Sprite,
} from './slice-sheet.js';
import {
  DEFAULT_BATCH,
  labelPrompt,
  LABEL_SYSTEM_PROMPT,
  parseLabelResponse,
  type ImageDescriber,
  type SpriteLabel,
} from './describe.js';
import { PROP_KINDS, type PropKind } from '../export/tiles.js';

export interface IndexedSprite extends Sprite, SpriteLabel {
  /** `<sheet>#<index>`：索引里的稳定主键，也是别人引用这块素材的方式 */
  id: string;
  sheet: string;
}

export interface SheetIndex {
  file: string;
  width: number;
  height: number;
  /** 这张图集是哪个模型标的；合并多轮索引后要能追得回来 */
  model?: string;
  sprites: IndexedSprite[];
}

export interface ArtIndex {
  version: 1;
  createdAt: string;
  /** 建索引用的模型名，换模型要能看出来 */
  model: string;
  source: string;
  sheets: SheetIndex[];
}

export interface BuildIndexOptions {
  source: string;
  /** 只处理这些文件名（不传就全扫） */
  files?: string[];
  /** 最多处理多少张图集 */
  limit?: number;
  /** 每次问模型多少个精灵 */
  batch?: number;
  describer: ImageDescriber;
  /** 允许模型建议的 prefab id（来自 kit） */
  prefabs?: string[];
  /**
   * 已经索引过的图集文件名。断点续跑用：跳过它们，不重复花模型钱。
   *
   * 200 多张图集要跑一两个小时，中途断一次就全白费——这是 212 张没跑完的
   * 真正原因（不是模型慢，是没人敢开一个两小时不能停的任务）。
   */
  skip?: string[];
  /**
   * 只索引文件名里含这些词的图集（逗号分隔，任一命中即可）。
   *
   * 素材库按题材打包（`Ancient_Chinese_*`、`wuxia-2`、`Ocean`、`Orc_Fortress`…），
   * 全套 216 张跑完要十几个小时，而其中三分之一和当前套件毫无关系。
   * 与其"全都跑一遍求心安"，不如按题材推进。
   */
  match?: string;
  /**
   * 每张图的"来源说明"，拼进打标签的提示词。
   *
   * 素材入库时用：画布节点的名字/prompt/操作历史是**消歧**信息，
   * 让模型判断"这是屋檐还是墙"，而不是直接当标签。
   */
  hints?: Record<string, string>;
  /**
   * 切分方式。
   * - `auto`（默认）：先按连通域切；如果切出多块但最大一块占了绝大部分前景，
   *   说明是描边/高光断开的碎片，退回整张；
   * - `whole`：整张当一个精灵（AI 生成的单件贴纸）。
   */
  sliceMode?: 'auto' | 'whole';
  onProgress?: (event: { sheet: string; done: number; total: number; batch: number; batches: number }) => void;
}

/**
 * 这次要处理哪些图集。
 *
 * 三件独立的事，顺序有意义：先排掉已索引的（断点续跑），再按题材过滤，
 * 最后才 `limit` 截断——否则 `--limit 8 --match wuxia` 会先在字母序里取 8 张，
 * 再过滤，很可能一张都不剩。
 */
export function selectSheets(
  files: string[],
  options: { skip?: string[]; match?: string; limit?: number },
): string[] {
  const skip = new Set(options.skip ?? []);
  const words = (options.match ?? '')
    .split(',')
    .map((word) => word.trim().toLowerCase())
    .filter(Boolean);
  const picked = files
    .filter((file) => !skip.has(file))
    .filter((file) => words.length === 0 || words.some((word) => file.toLowerCase().includes(word)));
  return picked.slice(0, options.limit ?? picked.length);
}

/**
 * 把新一轮索引并进旧索引。
 *
 * 断点续跑靠它：旧图集原样保留，新图集覆盖同名项。
 * 顺序上旧的在前面——索引文件的阅读顺序因此是"按首次索引时间"，不会跳来跳去。
 */
export function mergeIndexes(previous: ArtIndex | undefined, next: ArtIndex): ArtIndex {
  if (!previous) return next;
  const byFile = new Map(previous.sheets.map((sheet) => [sheet.file, sheet]));
  for (const sheet of next.sheets) byFile.set(sheet.file, sheet);
  return { ...next, sheets: [...byFile.values()] };
}

/** 整张图去掉透明边之后的包围盒，当作一个精灵 */
function wholeSprite(png: Png): Sprite {
  let minX = png.width;
  let minY = png.height;
  let maxX = -1;
  let maxY = -1;
  let area = 0;
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      if (png.data[(y * png.width + x) * 4 + 3] <= 16) continue;
      area += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: png.width, h: png.height, index: 1, area: 0 };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, index: 1, area };
}

/**
 * 这张图该怎么切。
 *
 * AI 生成的单件素材常有"描边/高光断开"的毛病：连通域会切成主体 + 一圈碎片，
 * 送进模型后编号里一半是碎片，标签也就跟着碎。所以当最大一块已经占掉
 * 绝大部分前景时，认定它是碎片拆分，退回整张。
 *
 * 阈值 0.75：真有两个物件的图，最大那块通常不到七成
 * （`青瓦木柱铺面` 那种 180×88 的店面 + 招牌是会分开的）。
 */
export function pickSprites(png: Png, mode: 'auto' | 'whole' = 'auto'): Sprite[] {
  if (mode === 'whole') return [wholeSprite(png)];
  const sprites = sliceSheet(png);
  if (sprites.length === 0) return [wholeSprite(png)];
  if (sprites.length === 1) return sprites;
  const whole = wholeSprite(png);
  const largest = sprites.reduce((left, right) => (left.area >= right.area ? left : right));
  if (whole.area > 0 && largest.area / whole.area > 0.75) return [whole];
  return sprites;
}

/**
 * 切图 + 让视觉模型认每一块，落成可查询的索引。
 *
 * 为什么会话要分批：一张图集切出来几十上百个精灵，全塞进一次请求，
 * 模型会开始漏编号（回答的 index 和图上印的对不上）。16 个一批是实测比较稳的量。
 * 编号必须由**拼版图上印的数字**决定，不能靠"第几个"，否则模型数错一个后面全错位。
 */
export async function buildArtIndex(options: BuildIndexOptions): Promise<ArtIndex> {
  if (!existsSync(options.source)) throw new Error(`art library not found: ${options.source}`);
  const batchSize = options.batch ?? DEFAULT_BATCH;
  const prefabs = options.prefabs ?? [];
  const all = readdirSync(options.source).filter((file) => file.endsWith('.png')).sort();
  const files = selectSheets(
    options.files && options.files.length > 0 ? options.files : all,
    options,
  );

  const sheets: SheetIndex[] = [];
  for (const file of files) {
    const png = decodePngImage(readFileSync(join(options.source, file)));
    const sprites = pickSprites(png, options.sliceMode ?? 'auto');
    const labelled: IndexedSprite[] = [];
    const batches = Math.ceil(sprites.length / batchSize);
    for (let start = 0; start < sprites.length; start += batchSize) {
      const chunk = sprites.slice(start, start + batchSize);
      const labels = await labelChunk(png, file, chunk, prefabs, options.describer, options.hints?.[file]);
      const byIndex = new Map(labels.map((label) => [label.index, label]));
      for (const sprite of chunk) {
        const label = byIndex.get(sprite.index);
        labelled.push({
          ...sprite,
          id: `${file}#${sprite.index}`,
          sheet: file,
          kind: label?.kind ?? 'unknown',
          label: label?.label ?? '',
          tags: label?.tags ?? [],
          prefab: label?.prefab ?? null,
          tileable: label?.tileable ?? false,
        });
      }
      options.onProgress?.({
        sheet: file,
        done: Math.min(sprites.length, start + batchSize),
        total: sprites.length,
        batch: Math.floor(start / batchSize) + 1,
        batches,
      });
    }
    sheets.push({ file, width: png.width, height: png.height, model: options.describer.name, sprites: labelled });
  }

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    model: options.describer.name,
    source: options.source,
    sheets,
  };
}

/**
 * 认一批精灵，解析不出来就对半拆再问。
 *
 * 模型偶尔会把整段回复花在"思考"上、正文为空（finish_reason=length），
 * 这时候一次请求里塞的精灵越多越容易翻车。对半拆是代价最小的兜底：
 * 4 个还解析不出来就说明不是批次大小的问题，直接报错并把原始回复带出去。
 */
async function labelChunk(
  png: Png,
  file: string,
  chunk: Sprite[],
  prefabs: string[],
  describer: ImageDescriber,
  hint?: string,
): Promise<SpriteLabel[]> {
  const sheetPng = contactSheet(png, chunk, { cols: 4, cell: 168 });
  const response = await describer.describe({
    imageBase64: encodePngImage(sheetPng).toString('base64'),
    system: LABEL_SYSTEM_PROMPT,
    user: labelPrompt({ sheetName: file, indices: chunk.map((sprite) => sprite.index), prefabs, hint }),
  });
  try {
    const labels = parseLabelResponse(response);
    // 模型偶尔会漏掉几个编号，缺的留给下一轮（kind=unknown），不编造
    return labels.filter((label) => chunk.some((sprite) => sprite.index === label.index));
  } catch (error) {
    if (chunk.length > 4) {
      const half = Math.ceil(chunk.length / 2);
      return [
        ...(await labelChunk(png, file, chunk.slice(0, half), prefabs, describer, hint)),
        ...(await labelChunk(png, file, chunk.slice(half), prefabs, describer, hint)),
      ];
    }
    throw new Error(
      `${file} index ${chunk.map((sprite) => sprite.index).join(',')}: ${(error as Error).message}; raw=${response.slice(0, 200)}`,
    );
  }
}

export interface ArtQuery {
  kind?: string;
  /** 命中 label 或 tags 就算 */
  text?: string;
  prefab?: string;
  sheet?: string;
  /** 只要可平铺的地形 */
  tileable?: boolean;
  limit?: number;
}

/** 查询：设计器/agent 说"要一个客栈"，拿到的就是能直接用的那块图。 */
export function findSprites(index: ArtIndex, query: ArtQuery = {}): IndexedSprite[] {
  const text = query.text?.toLowerCase().trim();
  const out: IndexedSprite[] = [];
  for (const sheet of index.sheets) {
    if (query.sheet && sheet.file !== query.sheet) continue;
    for (const sprite of sheet.sprites) {
      if (query.kind && sprite.kind !== query.kind) continue;
      if (query.prefab && sprite.prefab !== query.prefab) continue;
      if (query.tileable !== undefined && sprite.tileable !== query.tileable) continue;
      if (text) {
        const haystack = `${sprite.label} ${sprite.tags.join(' ')}`.toLowerCase();
        if (!haystack.includes(text)) continue;
      }
      out.push(sprite);
    }
  }
  // 大的优先：同样叫"酒馆"，200px 的那张比 40px 的碎片更有用
  out.sort((a, b) => (b.w * b.h) - (a.w * a.h));
  return query.limit ? out.slice(0, query.limit) : out;
}

export function indexStats(index: ArtIndex): {
  sheets: number;
  sprites: number;
  byKind: Record<string, number>;
  prefabs: Record<string, number>;
  labelled: number;
} {
  const byKind: Record<string, number> = {};
  const prefabs: Record<string, number> = {};
  let sprites = 0;
  let labelled = 0;
  for (const sheet of index.sheets) {
    for (const sprite of sheet.sprites) {
      sprites += 1;
      byKind[sprite.kind] = (byKind[sprite.kind] ?? 0) + 1;
      if (sprite.label) labelled += 1;
      if (sprite.prefab) prefabs[sprite.prefab] = (prefabs[sprite.prefab] ?? 0) + 1;
    }
  }
  return { sheets: index.sheets.length, sprites, byKind, prefabs, labelled };
}

export interface PrefabArtPick {
  prefab: string;
  sprite: IndexedSprite;
  /** 同一 prefab 的其他候选，导出时可以用来做变体 */
  alternatives: IndexedSprite[];
  /** 名字对不上、按体量兜底选的：图能用，但语义没匹配上 */
  shapeFallback?: boolean;
}

/**
 * 摊位、棚子、牌坊是"露天结构"：有顶没墙，站在里面能看见天。
 *
 * 模型会把它们归成 building（确实有屋顶），形态也和房子接近，于是
 * "形态兜底"很容易挑中——`smithy` 拿到过"红篷瓷碗摊"，一栋铁匠铺变成路边摊。
 * 这类结构能当景点、当集市，不能当房子。
 */
const OPEN_AIR_WORDS = ['摊', '篷', '棚', '牌坊', '栅', 'stall', 'canopy', 'stand'];

function looksEnclosed(sprite: IndexedSprite): boolean {
  const text = `${sprite.label ?? ''} ${sprite.tags.join(' ')}`.toLowerCase();
  return !OPEN_AIR_WORDS.some((word) => text.includes(word.toLowerCase()));
}

/**
 * 一个 prefab 能接受哪类素材。
 *
 * 按**占地**而不是角色：村子里的铁匠铺是 6×6（房子），演武场的兵器架是 3×3（道具），
 * 两者 role 都是 workshop。只按 role 放开 prop，铁匠铺会拿到 tags 带"染坊"的素帛晾晒架——
 * 体量对了，但那是件家具。房子大小的 prefab 只该接受建筑立绘。
 */
export function allowKindsForPrefab(prefab: {
  role: string;
  footprint: { minWidth: number; minHeight: number };
}): SpriteLabel['kind'][] {
  if (prefab.role === 'landmark') return ['building', 'gate'];
  const buildingSized = prefab.footprint.minWidth >= 5 && prefab.footprint.minHeight >= 5;
  return buildingSized ? ['building'] : ['building', 'prop', 'decoration'];
}

/**
 * prefab id 里的词 → 中文别名。
 *
 * 为什么还要这一层：模型给精灵标 prefab 时会出错——它把"青篷市集摊位"标成了
 * spar-platform（演武台），而我们是按这个标注挑图的，于是场地中央摆了个摊位。
 * 名字对不上标签的候选要降权，让"演武厅/练功堂"这种真·建筑赢。
 */
const PREFAB_HINTS: Record<string, string[]> = {
  spar: ['演武', '擂台', '校场', '比武', '练功', '武台'],
  platform: ['台', '坛', 'platform'],
  hall: ['厅', '堂', '殿', '馆'],
  gate: ['门', '牌坊', '楼', 'gate'],
  tower: ['楼', '塔', 'tower'],
  hut: ['居', '舍', '房', '屋', 'hut'],
  house: ['屋', '房', '舍', 'house'],
  weapon: ['兵器', '枪', '刀', '剑', '架', 'weapon'],
  rack: ['架', 'rack'],
  elixir: ['丹', '药', '阁', 'elixir'],
  pavilion: ['阁', '亭', 'pavilion'],
  viewing: ['观', '看台', 'viewing'],
  disciple: ['弟子', '学徒', 'disciple'],
  // 村落套件的角色词：同一套素材要能给"古镇"也挑出图，不然只有演武场有美术
  // '铺面/店面' 是这批图集里对'临街店铺'的叫法（酒馆正好是这一类）；
  // 只用 '铺' 会和 market 抢，所以收窄
  tavern: ['酒', '茶', '客栈', 'tea', 'inn', 'tavern', '铺面', '店面', '店'],
  market: ['市', '摊', '集', '铺', 'market', 'stall'],
  chapel: ['祠', '庙', '堂', '观', 'chapel', 'shrine'],
  smithy: ['铁', '匠', '炉', '锻', 'smithy', 'forge', '坊'],
  small: ['小', 'small'],
  long: ['长', '连排', 'long'],
};

/** 名字和标签对不对得上：命中一个词记 1 分。 */
function labelAffinity(prefabId: string, sprite: IndexedSprite): number {
  const words = prefabId.split(/[-_.]/).flatMap((token) => PREFAB_HINTS[token] ?? []);
  if (words.length === 0) return 0;
  const text = `${sprite.label ?? ''} ${sprite.tags.join(' ')}`.toLowerCase();
  return words.reduce((score, word) => (text.includes(word.toLowerCase()) ? score + 1 : score), 0);
}

/**
 * 从索引里给每个 prefab 挑一张立绘。
 *
 * 三条规则，都好解释：
 * 1. 只认 `kind=building` 且模型把它归到该 prefab 的；
 * 2. 形态优先——素材里 96×96 的方正小楼不该拿去当 9 格宽的联排长屋，
 *    用宽高比的距离（对数域）当主排序；
 * 3. 形态接近的里面取面积最大的（细节最多），再按 id 保证确定性。
 *
 * 一个都挑不到就留空：**不拿"最像"的凑**，缺美术一眼能看出来，配错要浪费一整轮。
 */
export function pickPrefabArt(
  index: ArtIndex,
  prefabs: Array<{ id: string; aspect: number; allowKinds?: SpriteLabel['kind'][] }>,
): PrefabArtPick[] {
  const picks: PrefabArtPick[] = [];
  const used = new Set<string>();
  for (const prefab of prefabs) {
    // 默认只认 building；山门这类 role=landmark 的可以用"牌坊"（kind=gate）——
    // 素材库把牌坊单独归了类，不放开的话山门永远只有色块。
    const allowed = prefab.allowKinds ?? ['building'];
    const bigEnough = (sprite: IndexedSprite): boolean => sprite.w >= 48 && sprite.h >= 48;
    let candidates = allowed
      .flatMap((kind) => findSprites(index, { kind, prefab: prefab.id }))
      .filter(bigEnough);
    // 模型只标出一个候选时，那个候选很可能是错的（演武台被标成市集摊位）。
    // 这时候按**名字**再捞一批：标签里有"演武/练功/校场"的建筑也算候选。
    if (candidates.length < 2) {
      const byName = allowed
        .flatMap((kind) => findSprites(index, { kind }))
        .filter((sprite) => bigEnough(sprite) && labelAffinity(prefab.id, sprite) > 0);
      candidates = [...new Map([...candidates, ...byName].map((sprite) => [sprite.id, sprite])).values()];
    }
    // 名字一个都对不上、模型也没标过（比如"铁匠铺"——这套图里根本没有）：
    // 退一步按**形态**兜底，但**只在建筑里找**。
    // 试过放开到所有 allowed（workshop 允许 prop），结果铁匠铺拿到了"素帛晾晒架"——
    // 一个挂白布的架子。它比色块更糟：色块诚实地表示"有建筑但没图"，
    // 空架子会让人以为布局错了。兜底结果打标记，免得被当成语义匹配。
    // 候选里一个名字对得上的都没有，同样判为不可信：
    // 模型会把"素帛晾晒架"标成 smithy（和当初把市集摊位标成 spar-platform 一样），
    // 这时 candidates 非空但全是错的，跟空没区别。
    const namedCandidate = candidates.some((sprite) => labelAffinity(prefab.id, sprite) > 0);
    let shapeFallback = false;
    if (!namedCandidate) {
      const buildingsOnly = allowed.filter((kind) => kind === 'building' || kind === 'gate');
      // 兜底只用**还没被占用**的建筑：把同一栋楼借给第二个 prefab，
      // 等于"两栋房长一样"——比留空更难发现（留空一眼就知道缺图）。
      // 池子空了就老实留空，让导出时退回色块。
      const pool = (buildingsOnly.length > 0 ? buildingsOnly : ['building' as const])
        .flatMap((kind) => findSprites(index, { kind }))
        .filter((sprite) => bigEnough(sprite) && !used.has(sprite.id))
        // 兜底的底线：得是个"房间"，不能是摊位/棚子/牌坊
        .filter(looksEnclosed);
      if (pool.length > 0) {
        candidates = pool;
        shapeFallback = true;
      }
    }
    if (candidates.length === 0) continue;
    const shapeDistance = (sprite: IndexedSprite) =>
      Math.abs(Math.log((sprite.w / sprite.h) / prefab.aspect));
    const maxAffinity = Math.max(...candidates.map((sprite) => labelAffinity(prefab.id, sprite)));
    const sorted = [...candidates].sort((a, b) => {
      // 先看名字对不对得上（模型标错 prefab 时，这一层能救回来），
      // 全都对不上（maxAffinity=0）就退回纯形态比较
      if (maxAffinity > 0) {
        const affinity = labelAffinity(prefab.id, b) - labelAffinity(prefab.id, a);
        if (affinity !== 0) return affinity;
      }
      const shape = shapeDistance(a) - shapeDistance(b);
      // 形态差 10% 以内就当同档，再比面积
      if (Math.abs(shape) > 0.1) return shape;
      const area = b.w * b.h - a.w * a.h;
      if (area !== 0) return area;
      return a.id < b.id ? -1 : 1;
    });
    // 尽量不重复用同一张图：一套镇子里每栋房都是同一张立绘，等于没有美术。
    // 有没用过的候选就换一个，实在只有一张就共用（诚实，但会在 picks 里看得出来）。
    const fresh = sorted.find((sprite) => !used.has(sprite.id)) ?? sorted[0];
    used.add(fresh.id);
    picks.push({
      prefab: prefab.id,
      sprite: fresh,
      alternatives: sorted.filter((sprite) => sprite !== fresh).slice(0, 4),
      ...(shapeFallback ? { shapeFallback: true } : {}),
    });
  }
  return picks;
}

/** 按 pick 结果把立绘写进 `<artDir>/<kitId>/<prefab>.png`（导出器按这个名字读）。 */
export function writePrefabArt(options: {
  index: ArtIndex;
  source: string;
  artDir: string;
  kitId: string;
  picks: PrefabArtPick[];
}): string[] {
  const dir = join(options.artDir, options.kitId);
  mkdirSync(dir, { recursive: true });
  const cache = new Map<string, Png>();
  const written: string[] = [];
  for (const pick of options.picks) {
    if (!cache.has(pick.sprite.sheet)) {
      cache.set(pick.sprite.sheet, decodePngImage(readFileSync(join(options.source, pick.sprite.sheet))));
    }
    const sheet = cache.get(pick.sprite.sheet) as Png;
    const cropped = cropSprite(sheet, pick.sprite);
    const file = join(dir, `${pick.prefab}.png`);
    writeFileSync(file, encodePngImage(cropped));
    written.push(file);
  }
  return written;
}

export interface PropArtPick {
  kind: PropKind;
  sprite: IndexedSprite;
}

/**
 * 每种道具的关键词。
 *
 * 素材库的标签是中文自由描述（"十八般兵器架"、"青瓦开放式观武厅"），没有受控词表，
 * 所以只能按词配。配错的代价比建筑小（道具是个 2×2 的小件），但也不能瞎配：
 * 一个词都对不上就留空，让程序画的色块顶着。
 */
const PROP_KEYWORDS: Record<PropKind, string[]> = {
  tree: ['tree', 'bamboo', 'pine', 'willow', '竹', '树', '松', '柳', '树林', '灌木'],
  well: ['well', '水井', '井'],
  lamp: ['lamp', 'lantern', 'brazier', 'torch', 'candle', '灯', '灯笼', '石灯', '火盆', '烛'],
  crate: ['crate', 'barrel', 'chest', 'basket', '箱', '桶', '筐', '篓', '柜'],
  sign: ['sign', 'flag', 'banner', 'stele', '幡', '旗', '牌', '匾', '碑', '招牌'],
  dock: ['dock', 'pier', 'boat', 'raft', '码头', '船', '桥', '木筏'],
  flower: ['flower', 'plant', 'bush', 'shrub', 'grass', 'pot', '花', '草', '盆栽', '盆景'],
};

/**
 * 从索引里给每种道具挑一个精灵。
 *
 * 只认小件（prop / tree / decoration）；建筑和墙段即使名字里带"架"也不该铺在院子里。
 * 打分看关键词命中，label 权重高（模型写的一句话最准），tags 次之；
 * 同分取面积大的——细节多，缩到格子里还能看出是什么。
 */
export function pickPropArt(
  index: ArtIndex,
  kinds: readonly PropKind[] = PROP_KINDS,
): PropArtPick[] {
  const sprites = index.sheets.flatMap((sheet) => sheet.sprites);
  const candidates = sprites.filter((sprite) =>
    (sprite.kind === 'prop' || sprite.kind === 'tree' || sprite.kind === 'decoration')
    && sprite.w >= 12 && sprite.h >= 12 && sprite.w <= 160 && sprite.h <= 160);
  const picks: PropArtPick[] = [];
  for (const kind of kinds) {
    const words = PROP_KEYWORDS[kind];
    const scored = candidates
      .map((sprite) => {
        const label = sprite.label?.toLowerCase() ?? '';
        const tags = sprite.tags.join(' ').toLowerCase();
        let score = 0;
        for (const word of words) {
          const needle = word.toLowerCase();
          if (label.includes(needle)) score += 3;
          if (tags.includes(needle)) score += 1;
        }
        // 模型自己把这块归成 tree 的，树就优先用它
        if (kind === 'tree' && sprite.kind === 'tree') score += 2;
        return { sprite, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const area = b.sprite.w * b.sprite.h - a.sprite.w * a.sprite.h;
        if (area !== 0) return area;
        return a.sprite.id < b.sprite.id ? -1 : 1;
      });
    if (scored.length === 0) continue;
    picks.push({ kind, sprite: scored[0].sprite });
  }
  return picks;
}

/** 写进 `<artDir>/<kitId>/props/<kind>.png`——导出器按这个名字读。 */
export function writePropArt(options: {
  index: ArtIndex;
  source: string;
  artDir: string;
  kitId: string;
  picks: PropArtPick[];
}): string[] {
  const dir = join(options.artDir, options.kitId, 'props');
  mkdirSync(dir, { recursive: true });
  const cache = new Map<string, Png>();
  const written: string[] = [];
  for (const pick of options.picks) {
    if (!cache.has(pick.sprite.sheet)) {
      cache.set(pick.sprite.sheet, decodePngImage(readFileSync(join(options.source, pick.sprite.sheet))));
    }
    const sheet = cache.get(pick.sprite.sheet) as Png;
    const file = join(dir, `${pick.kind}.png`);
    writeFileSync(file, encodePngImage(cropSprite(sheet, pick.sprite)));
    written.push(file);
  }
  return written;
}

export function writeIndex(file: string, index: ArtIndex): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  return file;
}

export function readIndex(file: string): ArtIndex {
  if (!existsSync(file)) throw new Error(`art index not found: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as ArtIndex;
}
