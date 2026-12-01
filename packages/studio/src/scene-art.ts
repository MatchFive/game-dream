import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PROP_KINDS,
  TERRAINS,
  cropSprite,
  decodePngImage,
  encodePngImage,
  findSprites,
  type ArtIndex,
  type IndexedSprite,
  type Kit,
} from '@gamedream/scene';
import { loadLibrary } from './library.js';

/**
 * 场景素材的"缺口"。
 *
 * 之前这台机器上只有一个约定：`<art>/<kit>/<prefab>.png` 存在就用、不存在就画占位
 * （灰底方块）。于是两种失败都无声：素材库里有对得上的图却没被用；没图也不生成。
 * 页面上的结果就是"一堆色块"。
 *
 * 这里把三件事分开说清楚：**已经有的 / 能从素材库补的 / 只能生成的**。
 */

export type ArtworkKind = 'prefab' | 'prop' | 'tile';

export interface ArtworkItem {
  kind: ArtworkKind;
  id: string;
  status: 'ready' | 'missing';
  /** 从素材库补上时记下用的是哪一块（排查"为什么用这张"时全靠它） */
  source?: string;
  /** 没有素材时给生成用的提示词 */
  prompt?: string;
}

export interface ArtworkPlan {
  kitId: string;
  dir: string;
  items: ArtworkItem[];
  ready: number;
  missing: number;
}

/** 道具种类 → 素材库里怎么找。词是给索引的 label/tags 用的，不是给模型的。 */
const PROP_KEYWORDS: Record<string, string[]> = {
  tree: ['竹', '松', '树', 'tree', 'bamboo'],
  well: ['井', 'water well', 'well'],
  lamp: ['灯笼', '宫灯', '灯', 'lantern', 'lamp'],
  crate: ['木箱', '箱', '木桶', 'crate', 'barrel', 'chest'],
  sign: ['匾', '招牌', '告示', '牌', 'sign', 'banner'],
  dock: ['码头', '栈桥', '船', 'dock', 'pier', 'boat'],
  flower: ['花', '兰', '盆栽', 'flower', 'blossom'],
};

/** 地形种类 → 生成提示词里怎么称呼它（英文 id 直接丢给模型只会得到一堆噪点） */
const TERRAIN_NAMES: Record<string, string> = {
  ground: '夯实的黄土地面',
  green: '细密的草地',
  road: '青灰色石板路面',
  plaza: '青石板铺成的广场地面',
  water: '清澈的池塘水面，浅蓝绿色，细微波纹与天光反光',
  sand: '浅黄色沙地',
  rock: '灰白色碎石崖壁',
  wall: '青砖砌成的城墙顶面',
};

/** 地形种类 → 找不到 tiles.json 时的兜底关键词 */
const TERRAIN_KEYWORDS: Record<string, string[]> = {
  ground: ['土', '地面', 'dirt', 'ground', 'earth'],
  green: ['草', 'grass'],
  road: ['石板', '铺地', '路', 'paving', 'stone', 'road'],
  plaza: ['石板', '广场', 'paving', 'plaza'],
  water: ['水', 'water'],
  sand: ['沙', 'sand'],
  rock: ['碎石', '岩石', 'rock', 'cliff'],
  wall: ['砖墙', '石墙', 'wall', 'brick'],
};

/** 露天构件不能当房子用：牌坊、摊子、棚子没有"室内"，塞进地块就是错位 */
const OPEN_AIR = ['摊', '篷', '棚', '牌坊', '栅', 'stall', 'canopy', 'stand'];

export function kitArtDir(root: string, kitId: string): string {
  return join(root, '.gamedream', 'studio', 'art', kitId);
}

function hasPng(dir: string, name: string): boolean {
  return existsSync(join(dir, `${name}.png`));
}

/** 地形变体（`ground-1.png`）也算有 */
function hasTerrain(dir: string, terrain: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((file) => file === `${terrain}.png` || file.startsWith(`${terrain}-`));
}

function readTileLabels(root: string, kitId: string): Record<string, string> {
  const file = join(kitArtDir(root, kitId), 'tiles.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { tiles?: Record<string, { label?: string }> };
    const out: Record<string, string> = {};
    for (const [kind, value] of Object.entries(parsed.tiles ?? {})) {
      if (value?.label) out[kind] = value.label;
    }
    return out;
  } catch {
    return {};
  }
}

/** 分数高者胜：同 prefab 里优先"真的建筑"、面积大的，排除露天构件 */
function scoreFor(sprite: IndexedSprite): number {
  let score = Math.min(60, Math.sqrt(sprite.w * sprite.h) / 4);
  if (sprite.kind === 'building') score += 40;
  else if (sprite.kind === 'building-part') score -= 10;
  else if (sprite.kind === 'prop' || sprite.kind === 'decoration') score -= 5;
  const label = `${sprite.label} ${sprite.tags.join(' ')}`.toLowerCase();
  if (OPEN_AIR.some((word) => label.includes(word.toLowerCase()))) score -= 60;
  return score;
}

/** 组合件不能当单个道具：一套"宝箱与红灯笼组合"放进场景会多出半个物件 */
const COMBO = ['组合', '一组', '一套', '屏', '柜', '桌', '椅', '案', '麻袋', '架'];

/**
 * 道具怎么挑。
 *
 * 只看"标签里有没有这个词"会挑出很离谱的东西：`花` 命中「四扇雕花折屏」、`竹` 命中
 * 「鱼篓组」。错的道具比没有道具更糟——它不是"画得不像"，是"根本不是那个东西"。
 * 所以按"词在标签里的位置 + 是不是单件 + 名字长短"打分，低于阈值宁可当缺口。
 */
function scoreProp(sprite: IndexedSprite, words: string[], kind: string): number {
  const label = sprite.label ?? '';
  const hit = words.some((word) => label.startsWith(word))
    ? 26
    : words.some((word) => label.includes(word))
      ? 14
      : 0;
  if (hit === 0) return 0;
  let score = hit - label.length * 0.4;
  if (kind === 'tree') score += sprite.kind === 'tree' ? 40 : sprite.kind === 'prop' ? 6 : 0;
  else score += sprite.kind === 'prop' ? 12 : sprite.kind === 'decoration' ? 6 : 0;
  if (COMBO.some((word) => label.includes(word))) score -= 30;
  return score;
}

function pickBest(candidates: IndexedSprite[]): IndexedSprite | undefined {
  return [...candidates].sort((left, right) => scoreFor(right) - scoreFor(left))[0];
}

function pickProp(index: ArtIndex, words: string[], kind: string): IndexedSprite | undefined {
  const candidates = searchSprites(index, words).filter((sprite) =>
    sprite.kind === 'prop' || sprite.kind === 'decoration' || sprite.kind === 'tree');
  const ranked = candidates
    .map((sprite) => ({ sprite, score: scoreProp(sprite, words, kind) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  return ranked[0]?.sprite;
}

function searchSprites(index: ArtIndex, words: string[], options: { kind?: string; tileable?: boolean } = {}): IndexedSprite[] {
  const seen = new Set<string>();
  const out: IndexedSprite[] = [];
  for (const word of words) {
    for (const sprite of findSprites(index, {
      text: word,
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.tileable !== undefined ? { tileable: options.tileable } : {}),
      limit: 40,
    })) {
      if (seen.has(sprite.id)) continue;
      seen.add(sprite.id);
      out.push(sprite);
    }
  }
  return out;
}

/** 从素材库里裁一块、按约定写进 kit 的素材目录 */
function exportSprite(index: ArtIndex, sprite: IndexedSprite, target: string): void {
  const sheet = index.sheets.find((entry) => entry.file === sprite.sheet);
  if (!sheet) throw new Error(`sheet missing: ${sprite.sheet}`);
  const full = join(index.source, sprite.sheet);
  if (!existsSync(full)) throw new Error(`素材库里的图不在了：${full}`);
  const png = decodePngImage(readFileSync(full));
  const cropped = encodePngImage(cropSprite(png, sprite));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, cropped);
}

/** 给生成用的提示词：说清楚"这是一张要贴进游戏的素材"，不是一句主题词 */
function prefabPrompt(kit: Kit, prefabId: string): string {
  const prefab = kit.prefabs.find((item) => item.id === prefabId);
  const roof = prefab?.roof === 'flat' ? '平顶' : prefab?.roof === 'hip' ? '庑殿顶' : '硬山双坡屋顶';
  const role: Record<string, string> = {
    house: '民居',
    shop: '店铺',
    workshop: '作坊',
    civic: '公共建筑',
    landmark: '地标建筑',
    dock: '临水建筑',
  };
  return [
    `单栋${role[prefab?.role ?? 'house'] ?? '建筑'}，${kit.style === 'east-asian' || kit.id.includes('cn') || kit.id.includes('arena') ? '中国古典风格' : ''}`,
    roof,
    '正面略微俯视的游戏素材',
    '主体居中，背景完全透明，不画地面、不画阴影外的场景',
  ].filter(Boolean).join('，');
}

function propPrompt(kind: string): string {
  const names: Record<string, string> = {
    tree: '一棵树',
    well: '一口水井',
    lamp: '一盏宫灯',
    crate: '一个木箱',
    sign: '一块木牌',
    dock: '一段木栈桥',
    flower: '一丛花',
  };
  return `${names[kind] ?? kind}，中国古典风格的游戏场景道具，单个物件，正面视角，背景完全透明`;
}

/**
 * 算一遍这个套件的素材情况。
 *
 * `importMissing` 为真时顺手把能从素材库补的写进 kit 目录——补素材是**确定性**的
 * （索引里写着这块是 market-hall），没有理由让人再点一次。
 */
export function planKitArtwork(
  root: string,
  kit: Kit,
  options: { libraryDir?: string; importMissing?: boolean } = {},
): ArtworkPlan {
  const dir = kitArtDir(root, kit.id);
  const index = loadLibrary(root, options.libraryDir);
  const items: ArtworkItem[] = [];

  for (const prefab of kit.prefabs) {
    if (hasPng(dir, prefab.id)) {
      items.push({ kind: 'prefab', id: prefab.id, status: 'ready' });
      continue;
    }
    const match = index
      ? pickBest(index.sheets.flatMap((sheet) => sheet.sprites.filter((sprite) => sprite.prefab === prefab.id)))
      : undefined;
    if (match && index && options.importMissing) {
      try {
        exportSprite(index, match, join(dir, `${prefab.id}.png`));
        items.push({ kind: 'prefab', id: prefab.id, status: 'ready', source: `${match.label} (${match.id})` });
        continue;
      } catch {
        // 图不在了/解码失败：当作没有，走生成
      }
    }
    items.push({
      kind: 'prefab',
      id: prefab.id,
      status: 'missing',
      prompt: prefabPrompt(kit, prefab.id),
    });
  }

  for (const kind of PROP_KINDS) {
    if (hasPng(join(dir, 'props'), kind)) {
      items.push({ kind: 'prop', id: kind, status: 'ready' });
      continue;
    }
    const match = index ? pickProp(index, PROP_KEYWORDS[kind] ?? [kind], kind) : undefined;
    if (match && index && options.importMissing) {
      try {
        exportSprite(index, match, join(dir, 'props', `${kind}.png`));
        items.push({ kind: 'prop', id: kind, status: 'ready', source: `${match.label} (${match.id})` });
        continue;
      } catch {
        // 同上
      }
    }
    items.push({
      kind: 'prop',
      id: kind,
      status: 'missing',
      prompt: propPrompt(kind),
    });
  }

  const labels = readTileLabels(root, kit.id);
  for (const terrain of TERRAINS) {
    if (hasTerrain(join(dir, 'tiles'), terrain)) {
      items.push({ kind: 'tile', id: terrain, status: 'ready' });
      continue;
    }
    const words = [labels[terrain], ...(TERRAIN_KEYWORDS[terrain] ?? [])].filter(Boolean) as string[];
    const match = index ? pickBest(searchSprites(index, words, { tileable: true })) : undefined;
    if (match && index && options.importMissing) {
      try {
        exportSprite(index, match, join(dir, 'tiles', `${terrain}.png`));
        items.push({ kind: 'tile', id: terrain, status: 'ready', source: `${match.label} (${match.id})` });
        continue;
      } catch {
        // 同上
      }
    }
    items.push({
      kind: 'tile',
      id: terrain,
      status: 'missing',
      prompt: `${labels[terrain] ?? TERRAIN_NAMES[terrain] ?? terrain}，俯视地面纹理，四方连续可平铺、无接缝，像素风；只画材质本身，不要出现任何物件、植物、道具或建筑`,
    });
  }

  const missing = items.filter((item) => item.status === 'missing').length;
  return { kitId: kit.id, dir, items, ready: items.length - missing, missing };
}

/** 生成结果写哪儿：和 tiles/props/prefab 各自的约定一致 */
export function targetForPlanItem(plan: ArtworkPlan, item: ArtworkItem): string {
  if (item.kind === 'prefab') return join(plan.dir, `${item.id}.png`);
  if (item.kind === 'prop') return join(plan.dir, 'props', `${item.id}.png`);
  return join(plan.dir, 'tiles', `${item.id}.png`);
}

export interface ArtworkGenerateState {
  id: string;
  kitId: string;
  total: number;
  done: number;
  status: 'running' | 'done' | 'failed';
  current?: string;
  log: Array<{ id: string; kind: ArtworkKind; ok: boolean; detail?: string }>;
}

/**
 * 缺口 → 生成任务。
 *
 * 一次一张、串行：ComfyUI 是单队列，并行发只会让每个任务都变慢；串行还能把
 * "生成到第几张"如实报出来——批量任务最怕的就是转半天不知道在干什么。
 */
export async function generateArtwork(
  plan: ArtworkPlan,
  generate: (prompt: string, kind: ArtworkKind, id: string) => Promise<string | null>,
  onProgress: (state: ArtworkGenerateState) => void,
): Promise<ArtworkGenerateState> {
  const missing = plan.items.filter((item) => item.status === 'missing');
  const state: ArtworkGenerateState = {
    id: `art-${Date.now().toString(36)}`,
    kitId: plan.kitId,
    total: missing.length,
    done: 0,
    status: 'running',
    log: [],
  };
  onProgress(state);

  for (const item of missing) {
    state.current = `${item.kind}:${item.id}`;
    onProgress(state);
    try {
      const file = await generate(item.prompt ?? item.id, item.kind, item.id);
      if (!file) throw new Error('没有产出文件');
      const target = targetForPlanItem(plan, item);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(file));
      state.log.push({ id: item.id, kind: item.kind, ok: true });
      state.done += 1;
    } catch (error) {
      state.log.push({ id: item.id, kind: item.kind, ok: false, detail: (error as Error).message });
    }
    onProgress(state);
  }

  state.status = 'done';
  state.current = undefined;
  onProgress(state);
  return state;
}
