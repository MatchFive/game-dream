import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PROP_KINDS, TERRAINS, inspectTile, type Terrain, type PropKind } from './tiles.js';

// ESM 里没有 require；pngjs 也没有类型，这里只用到同步读写
const require = createRequire(import.meta.url);
const { PNG } = require('pngjs') as {
  PNG: {
    sync: {
      read: (buffer: Buffer) => { width: number; height: number; data: Buffer };
      write: (image: { width: number; height: number; data: Buffer }) => Buffer;
    };
  };
};

type Png = { width: number; height: number; data: Buffer };

/**
 * 素材选取表：**哪张图的哪一格**当哪种地形/道具。
 *
 * 这张表是数据，不是代码。换素材库、换题材只要改表重跑，
 * 不用动求解器、导出器、kit 定义——这是"素材能持续接进来"的前提。
 */
export interface TilePicks {
  kitId: string;
  /** 裁剪单元边长（像素）。A2/A4 是 96。 */
  cellSize?: number;
  note?: string;
  terrain?: Partial<Record<Terrain, TilePick[]>>;
  props?: Partial<Record<PropKind, TilePick>>;
}

export interface TilePick {
  /** 相对素材库根的路径 */
  file: string;
  /** [行, 列]，按 cellSize 切 */
  cell?: [number, number];
  /** [x, y, w, h]，直接给像素（道具常用） */
  rect?: [number, number, number, number];
  /**
   * 以单元内这个点为中心的搜索半径。A2 单元上半是 autotile 四角、下半才是本体纹理，
   * 所以一般取 `at: [24, 72]`；不给就自己挑"最平最无缝"的一块。
   */
  at?: [number, number];
  radius?: number;
  /** false = 整格缩放到 tileSize，不做无缝搜索 */
  auto?: boolean;
  /**
   * 模型当时怎么说的（"青灰长砖铺地"、置信度）。存进选取表是为了事后可读：
   * `scene assets verify` 靠它判断"这块瓦片的意思对不对"，而不是只看亮度。
   */
  label?: string;
  confidence?: number;
  /** 和这套 kit 建筑立绘的色调协调度 0..1 */
  harmony?: number;
}

export interface TileImportResult {
  kitDir: string;
  files: string[];
  terrains: Terrain[];
  props: PropKind[];
  /**
   * 因为"裁出来不能用"而没写的候选（太暗 / 太透）。
   * 不写文件是有意的：导出时这个地形会退回程序画的色块，
   * 比塞一张黑图诚实，也比让人以为"这就是石墙"好。
   */
  skipped: Array<{ terrain: Terrain; file: string; reason: string }>;
}

const boxOf = (pick: TilePick, cellSize: number) => {
  if (pick.cell) {
    const [row, col] = pick.cell;
    return { x: col * cellSize, y: row * cellSize, w: cellSize, h: cellSize };
  }
  const [x, y, w, h] = pick.rect ?? [0, 0, cellSize, cellSize];
  return { x, y, w, h };
};

/**
 * 在单元里找最"可平铺"的 size×size 窗口。
 *
 * 打分 = 左右/上下 wrap 的色差（接缝）×3 + 内部梯度 ×0.15。
 * 选了 `at` 就只在附近找——否则会挑到单元里另一半完全不同的材质。
 */
export function bestWindows(
  png: Png,
  box: { x: number; y: number; w: number; h: number },
  size: number,
  hint?: { at: [number, number]; radius?: number },
  limit = 8,
): Array<{ x: number; y: number; w: number; h: number; score: number }> {
  const found: Array<{ x: number; y: number; score: number }> = [];
  const radius = hint ? (hint.radius ?? 24) : null;
  const hx = hint ? box.x + hint.at[0] : 0;
  const hy = hint ? box.y + hint.at[1] : 0;
  for (let oy = 0; oy + size <= box.h; oy += 4) {
    for (let ox = 0; ox + size <= box.w; ox += 4) {
      if (radius !== null) {
        const cx = box.x + ox + size / 2;
        const cy = box.y + oy + size / 2;
        if (Math.abs(cx - hx) > radius || Math.abs(cy - hy) > radius) continue;
      }
      let seamV = 0;
      let seamH = 0;
      let smooth = 0;
      for (let i = 0; i < size; i += 1) {
        const a = ((box.y + oy + i) * png.width + (box.x + ox)) * 4;
        const b = ((box.y + oy + i) * png.width + (box.x + ox + size - 1)) * 4;
        seamV += Math.abs(png.data[a] - png.data[b])
          + Math.abs(png.data[a + 1] - png.data[b + 1])
          + Math.abs(png.data[a + 2] - png.data[b + 2]);
        const c = ((box.y + oy) * png.width + (box.x + ox + i)) * 4;
        const d = ((box.y + oy + size - 1) * png.width + (box.x + ox + i)) * 4;
        seamH += Math.abs(png.data[c] - png.data[d])
          + Math.abs(png.data[c + 1] - png.data[d + 1])
          + Math.abs(png.data[c + 2] - png.data[d + 2]);
      }
      for (let y = 0; y < size - 1; y += 1) {
        for (let x = 0; x < size - 1; x += 1) {
          const a = ((box.y + oy + y) * png.width + (box.x + ox + x)) * 4;
          smooth += Math.abs(png.data[a] - png.data[a + 4]) + Math.abs(png.data[a] - png.data[a + png.width * 4]);
        }
      }
      const score = seamV * 3 + seamH * 3 + smooth * 0.15;
      found.push({ x: box.x + ox, y: box.y + oy, score });
    }
  }
  // 按空间分桶再排序：否则前 N 名会全落在同一块平滑区域里
  // （阴影区的接缝分数最低，正好是最不该选的地方），
  // 候选看着有 8 个，其实只试了一个位置。
  const half = Math.max(1, Math.floor(size / 2));
  const buckets = new Map<string, { x: number; y: number; score: number }>();
  for (const item of found) {
    const key = `${Math.floor((item.x - box.x) / half)}:${Math.floor((item.y - box.y) / half)}`;
    const prev = buckets.get(key);
    if (!prev || item.score < prev.score) buckets.set(key, item);
  }
  return [...buckets.values()]
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((item) => ({ x: item.x, y: item.y, w: size, h: size, score: Math.round(item.score) }));
}

/**
 * 接缝最不明显的窗口。
 *
 * 注意这只回答"拼起来接不接得上"，不回答"这块图能不能用"——
 * 它完全可能选到一块阴影上（wall 就是这么连续三次裁出亮度 4 的）。
 * 要能用的窗口请用 `bestWindows` 逐个过 `inspectTile`。
 */
export function bestWindow(
  png: Png,
  box: { x: number; y: number; w: number; h: number },
  size: number,
  hint?: { at: [number, number]; radius?: number },
): { x: number; y: number; w: number; h: number; score: number } {
  const first = bestWindows(png, box, size, hint, 1)[0];
  if (first) return first;
  return { x: box.x, y: box.y, w: size, h: size, score: 0 };
}

/**
 * 面积平均降采样。
 *
 * 96→32 直接用最近邻会丢掉三格里的两格，纹理变成噪点；平均采样才留得住材质。
 * 尺寸相同就直接搬（像素风不能插值）。
 */
export function resample(png: Png, box: { x: number; y: number; w: number; h: number }, size: number): Png {
  const source = crop(png, box);
  if (box.w === size && box.h === size) return source;
  const out: Png = { width: size, height: size, data: Buffer.alloc(size * size * 4) };
  const sx = box.w / size;
  const sy = box.h / size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      const x0 = Math.floor(x * sx);
      const y0 = Math.floor(y * sy);
      const x1 = Math.min(box.w, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      const y1 = Math.min(box.h, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
      for (let yy = y0; yy < y1; yy += 1) {
        for (let xx = x0; xx < x1; xx += 1) {
          const o = (yy * source.width + xx) * 4;
          const alpha = source.data[o + 3] / 255;
          r += source.data[o] * alpha;
          g += source.data[o + 1] * alpha;
          b += source.data[o + 2] * alpha;
          a += alpha;
          n += 1;
        }
      }
      const d = (y * size + x) * 4;
      if (a > 0) {
        out.data[d] = Math.round(r / a);
        out.data[d + 1] = Math.round(g / a);
        out.data[d + 2] = Math.round(b / a);
      }
      out.data[d + 3] = Math.round((a / Math.max(1, n)) * 255);
    }
  }
  return out;
}

function crop(png: Png, box: { x: number; y: number; w: number; h: number }): Png {
  const out = Buffer.alloc(box.w * box.h * 4);
  for (let y = 0; y < box.h; y += 1) {
    for (let x = 0; x < box.w; x += 1) {
      const s = ((box.y + y) * png.width + (box.x + x)) * 4;
      const d = (y * box.w + x) * 4;
      out[d] = png.data[s];
      out[d + 1] = png.data[s + 1];
      out[d + 2] = png.data[s + 2];
      out[d + 3] = png.data[s + 3];
    }
  }
  return { width: box.w, height: box.h, data: out };
}

/**
 * 把外部素材库的瓦片整理进 `<artDir>/<kitId>/tiles|props/`。
 *
 * 产物是**派生数据**（本地缓存，可重建），仓库里只留选取表——所以换素材、
 * 换题材都不用提交二进制文件。导出器按同名约定读取，两边不需要互相知道。
 */
/**
 * 合并两次选取表。
 *
 * `--key plaza` 只挑了石板，但选取表是"这套地形的完整决定"：
 * 覆盖写会把 ground/road 的记录抹掉，之后既不能复现，也不能用
 * `scene tiles import --picks` 重建（只能再花一次模型钱）。
 * 换套件时则整份换掉——不同 kit 的选取不能混。
 */
export function mergePicks(previous: TilePicks | undefined, next: TilePicks): TilePicks {
  if (!previous || previous.kitId !== next.kitId) return next;
  return {
    ...next,
    terrain: { ...previous.terrain, ...next.terrain },
    props: { ...previous.props, ...next.props },
  };
}

export function importTiles(options: {
  source: string;
  artDir: string;
  picks: TilePicks;
  tileSize?: number;
}): TileImportResult {
  const tileSize = options.tileSize ?? 32;
  const cellSize = options.picks.cellSize ?? 96;
  const kitDir = join(options.artDir, options.picks.kitId);
  if (!existsSync(options.source)) throw new Error(`asset library not found: ${options.source}`);

  // 只清"这次要重写的"那几张：只写不删的话，换选取表之后旧文件会作为额外变体
  // 被读进去（上一版的地板混进这一版的石板路，极难看出是哪来的）；
  // 但把整个目录清空同样错——`--key plaza` 会把 wall / road 一起删掉，
  // 而它们是另一个 key 的产物，表现是"重挑石板之后城墙突然没了"。
  const touchedTerrains = TERRAINS.filter((terrain) => (options.picks.terrain?.[terrain]?.length ?? 0) > 0);
  const touchedProps = PROP_KINDS.filter((kind) => Boolean(options.picks.props?.[kind]));
  const clearKey = (sub: string, keys: string[]): void => {
    const dir = join(kitDir, sub);
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!keys.some((key) => file === `${key}.png` || file.startsWith(`${key}-`))) continue;
      rmSync(join(dir, file), { force: true });
    }
  };
  clearKey('tiles', touchedTerrains);
  clearKey('props', touchedProps);

  const cache = new Map<string, Png>();
  const load = (file: string): Png => {
    if (!cache.has(file)) {
      const full = join(options.source, file);
      if (!existsSync(full)) throw new Error(`missing sheet: ${file}`);
      cache.set(file, PNG.sync.read(readFileSync(full)));
    }
    return cache.get(file) as Png;
  };

  const files: string[] = [];
  const skipped: TileImportResult['skipped'] = [];
  const write = (sub: string, name: string, image: Png): void => {
    const dir = join(kitDir, sub);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, PNG.sync.write(image));
    files.push(file);
  };

  const terrains: Terrain[] = [];
  for (const terrain of TERRAINS) {
    const picks = options.picks.terrain?.[terrain];
    if (!picks || picks.length === 0) continue;
    terrains.push(terrain);
    picks.forEach((pick, index) => {
      const png = load(pick.file);
      const cell = boxOf(pick, cellSize);
      // 接缝分数高的窗口不一定能用（可能整块落在阴影上）。按接缝从好到差
      // 逐个试，第一个过 inspectTile 的才写盘；都不行再退回整格缩放。
      const options = pick.auto === false
        ? [cell]
        : [
            ...bestWindows(png, cell, tileSize, pick.at ? { at: pick.at, radius: pick.radius } : undefined, 8),
            { ...cell },
          ];
      // 选完窗口要**验一下取出来的图**：bestWindow 找的是"接缝最不明显"的窗口，
      // 它可能滑到一块阴影上——模型说是石墙，切出来亮度 4。验不过就换候选窗口，
      // 全都不行就不写文件（导出时退回色块，比塞一张黑图诚实）。
      const usable = options.find((box) => inspectTile(resample(png, box, tileSize)).ok);
      if (!usable) {
        skipped.push({ terrain, file: pick.file, reason: '裁出来的窗口不可用（太暗/太透）' });
        return;
      }
      write('tiles', index === 0 ? `${terrain}.png` : `${terrain}-${index}.png`, resample(png, usable, tileSize));
    });
  }

  const props: PropKind[] = [];
  for (const kind of PROP_KINDS) {
    const pick = options.picks.props?.[kind];
    if (!pick) continue;
    props.push(kind);
    write('props', `${kind}.png`, crop(load(pick.file), boxOf(pick, cellSize)));
  }

  return { kitDir, files, terrains, props, skipped };
}
