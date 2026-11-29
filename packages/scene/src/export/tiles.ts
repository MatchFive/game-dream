import { encodePng } from '@gamedream/core';
import type { SceneLayout } from '../schema.js';

/**
 * 地形图层打散成瓦片：地面、草地、道路、广场、水面，以及 S13 新增的
 * 沙滩（海岸线）、岩石（崖壁）、墙（城墙）。
 * 每种地形一到两个变体，按格子坐标确定性挑一个——同一张图不会出现"补丁感"，
 * 又不会因为纯色而显得像色块图。
 */
export type Terrain = 'ground' | 'green' | 'road' | 'plaza' | 'water' | 'sand' | 'rock' | 'wall';

export const TERRAINS: Terrain[] = ['ground', 'green', 'road', 'plaza', 'water', 'sand', 'rock', 'wall'];

const VARIANTS: Record<Terrain, number> = {
  ground: 3,
  green: 2,
  road: 1,
  plaza: 1,
  water: 2,
  sand: 2,
  rock: 2,
  wall: 1,
};

/** 一张已经解码的 RGBA 图（宽、高、逐像素数据）。 */
export interface TileImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/**
 * 外部瓦片：素材库里切好的真图，代替程序画的色块。
 *
 * 之前所有地表与道具都是代码逐像素画的——能看出"这是草地"但看不出"这是草地"，
 * 是场景看着像色块图的主因。给到这里就整张替换，没给的地形继续程序生成，
 * 所以可以一张一张接入，不必等素材齐。
 */
export interface TileSource {
  /** 每种地形的候选瓦片（会被最近邻缩放到 tileSize，一张一个变体） */
  terrain?: Partial<Record<Terrain, TileImage[]>>;
  /** 每种道具一张图（透明底，等比缩进一格，底边对齐） */
  props?: Partial<Record<PropKind, TileImage>>;
}

/** 最近邻缩放贴图到 atlas 的 (dx, dy, dw, dh)；stretch=false 时保持等比。 */
/**
 * 一张素材瓦片能不能用。
 *
 * 视觉模型挑瓦片会挑到"看着像石墙"其实是阴影的图——铺满地图就是一条黑杠。
 * 这类错不会让任何一步失败：图能加载、图集能生成、引擎能跑。
 * 所以在这里做一次硬检查，不合格的直接退回程序画的色块。
 */
export function inspectTile(image: TileImage): { ok: boolean; reason?: string } {
  const total = image.width * image.height;
  if (total <= 0) return { ok: false, reason: '空图' };
  let opaque = 0;
  let luma = 0;
  for (let i = 0; i < total; i += 1) {
    const offset = i * 4;
    const alpha = image.data[offset + 3];
    if (alpha < 16) continue;
    opaque += 1;
    luma += 0.299 * image.data[offset] + 0.587 * image.data[offset + 1] + 0.114 * image.data[offset + 2];
  }
  const coverage = opaque / total;
  if (coverage < 0.6) return { ok: false, reason: `透出底了（不透明 ${Math.round(coverage * 100)}%）` };
  const mean = luma / Math.max(1, opaque);
  if (mean < 26) return { ok: false, reason: `太暗（亮度 ${Math.round(mean)}）` };
  if (mean > 242) return { ok: false, reason: `太亮（亮度 ${Math.round(mean)}）` };
  return { ok: true };
}

/** 过一遍素材，挑出不能用的（导出时退回色块，并写进交接检查）。 */
export function droppedTiles(source: TileSource): Array<{ terrain: Terrain; reason: string }> {
  const dropped: Array<{ terrain: Terrain; reason: string }> = [];
  for (const terrain of TERRAINS) {
    for (const image of source.terrain?.[terrain] ?? []) {
      const verdict = inspectTile(image);
      if (!verdict.ok) dropped.push({ terrain, reason: verdict.reason ?? '不可用' });
    }
  }
  return dropped;
}

/**
 * 四邻接边缘掩码：哪几条边挨着别的地形。
 *
 * 位序是 N=1 E=2 S=4 W=8。有了它，两块地形的交界处不会是一刀切——
 * 每格在自己的边缘压一圈暗，读起来像"土压着草"，而不是贴纸拼图。
 */
export const EDGE_MASKS = 16;

/**
 * 在瓦片的一侧或多侧压一圈暗边。
 *
 * 不用专门的过渡素材：素材库里没有 47 张 autotile，只有单张瓦片。
 * 压暗是廉价的替代方案，效果是"高差/脏边"，肉眼读得出地块边界。
 */
function applyEdgeShade(
  rgba: Buffer,
  width: number,
  ox: number,
  oy: number,
  size: number,
  mask: number,
): void {
  if (mask === 0) return;
  const band = Math.max(2, Math.round(size * 0.12));
  const strength = 0.3;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let shade = 0;
      if (mask & 1) shade = Math.max(shade, 1 - y / band);
      if (mask & 4) shade = Math.max(shade, 1 - (size - 1 - y) / band);
      if (mask & 8) shade = Math.max(shade, 1 - x / band);
      if (mask & 2) shade = Math.max(shade, 1 - (size - 1 - x) / band);
      if (shade <= 0) continue;
      const offset = ((oy + y) * width + ox + x) * 4;
      const k = 1 - strength * shade;
      rgba[offset] = Math.round(rgba[offset] * k);
      rgba[offset + 1] = Math.round(rgba[offset + 1] * k);
      rgba[offset + 2] = Math.round(rgba[offset + 2] * k);
    }
  }
}

/** 镜像方式：无缝瓦片做这三种变换后仍然无缝。 */
const MIRROR_MODES = ['x', 'y', 'xy'] as const;

/**
 * 镜像一张瓦片。只翻像素，不改尺寸——
 * 用来从一张素材里造出看不出重复的变体，不需要再跑一次模型。
 */
function flipImage(image: TileImage, mode: 'x' | 'y' | 'xy'): TileImage {
  const { width, height, data } = image;
  const out = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sx = mode === 'x' || mode === 'xy' ? width - 1 - x : x;
      const sy = mode === 'y' || mode === 'xy' ? height - 1 - y : y;
      const from = (sy * width + sx) * 4;
      const to = (y * width + x) * 4;
      out[to] = data[from];
      out[to + 1] = data[from + 1];
      out[to + 2] = data[from + 2];
      out[to + 3] = data[from + 3];
    }
  }
  return { width, height, data: out };
}

function blitScaled(
  target: Buffer,
  targetWidth: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  image: TileImage,
  stretch: boolean,
): void {
  const scale = stretch
    ? [dw / image.width, dh / image.height]
    : [Math.min(dw / image.width, dh / image.height), Math.min(dw / image.width, dh / image.height)];
  const w = Math.round(image.width * scale[0]);
  const h = Math.round(image.height * scale[1]);
  const ox = dx + Math.floor((dw - w) / 2);
  const oy = dy + Math.floor((dh - h) / 2);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(image.width - 1, Math.floor(x / scale[0]));
      const sy = Math.min(image.height - 1, Math.floor(y / scale[1]));
      const source = (sy * image.width + sx) * 4;
      const alpha = image.data[source + 3] / 255;
      if (alpha < 0.02) continue;
      const offset = ((oy + y) * targetWidth + ox + x) * 4;
      target[offset] = Math.round(image.data[source] * alpha + target[offset] * (1 - alpha));
      target[offset + 1] = Math.round(image.data[source + 1] * alpha + target[offset + 1] * (1 - alpha));
      target[offset + 2] = Math.round(image.data[source + 2] * alpha + target[offset + 2] * (1 - alpha));
      target[offset + 3] = 255;
    }
  }
}

/** 等比缩进一格、底边对齐、水平居中——道具的"站在地上"感全靠底边对齐。 */
function blitFit(
  target: Buffer,
  targetWidth: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  image: TileImage,
): void {
  const scale = Math.min(dw / image.width, dh / image.height);
  const w = Math.max(1, Math.round(image.width * scale));
  const h = Math.max(1, Math.round(image.height * scale));
  const ox = dx + Math.floor((dw - w) / 2);
  const oy = dy + (dh - h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(image.width - 1, Math.floor(x / scale));
      const sy = Math.min(image.height - 1, Math.floor(y / scale));
      const source = (sy * image.width + sx) * 4;
      const alpha = image.data[source + 3] / 255;
      if (alpha < 0.02) continue;
      const offset = ((oy + y) * targetWidth + ox + x) * 4;
      target[offset] = Math.round(image.data[source] * alpha + target[offset] * (1 - alpha));
      target[offset + 1] = Math.round(image.data[source + 1] * alpha + target[offset + 1] * (1 - alpha));
      target[offset + 2] = Math.round(image.data[source + 2] * alpha + target[offset + 2] * (1 - alpha));
      target[offset + 3] = 255;
    }
  }
}

export interface TileAtlas {
  png: Buffer;
  tileSize: number;
  /** 每种地形在 atlas 里的起始列（全部排在第 0 行） */
  start: Record<Terrain, number>;
  variants: Record<Terrain, number>;
  /** 道具瓦片：透明底，叠在地形层之上 */
  propStart: Record<PropKind, number>;
  total: number;
}

/**
 * 道具瓦片：树、井、灯、箱、招牌、码头、花。
 *
 * 和地形瓦片的关键区别是**透明底**——地形是铺满的色块，道具是浮在地面上的
 * 一个小图。之前的导出根本不含道具，城里的院子、广场、街边全是空的，
 * 这是"看着像色块图"最直接的原因。
 */
export type PropKind = 'tree' | 'well' | 'lamp' | 'crate' | 'sign' | 'dock' | 'flower';

export const PROP_KINDS: PropKind[] = ['tree', 'well', 'lamp', 'crate', 'sign', 'dock', 'flower'];

const hexToRgb = (hex: string): [number, number, number] => {
  const value = hex.replace('#', '');
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
};

const rgbToHex = (rgb: [number, number, number]): string =>
  `#${rgb.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')).join('')}`;

/** 把 a 往 b 混合 t（0 = 全 a，1 = 全 b）。 */
const mix = (a: string, b: string, t: number): string => {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex([ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t]);
};

const darken = (hex: string, amount: number): string => mix(hex, '#000000', amount);

/**
 * 补齐新地形的颜色：kit 可以显式给 sand/rock/wall，没给就按既有色推。
 * 这样老 kit 不用改也能导出海岸与城墙，不会因为缺颜色而崩。
 */
function resolvePalette(layout: SceneLayout): Record<Terrain, string> {
  const palette = layout.palette;
  return {
    ground: palette.ground,
    green: palette.green,
    road: palette.road,
    plaza: palette.plaza,
    water: palette.water,
    sand: palette.sand ?? mix(palette.ground, '#f2e7c9', 0.6),
    rock: palette.rock ?? darken(palette.ground, 0.42),
    wall: palette.wall ?? darken(palette.road, 0.4),
  };
}

/** 确定性噪声：同一个格子每次导出都得到同一个偏移量。 */
function hash(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 2654435761) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function renderTileAtlas(layout: SceneLayout, source: TileSource = {}): TileAtlas {
  const tileSize = layout.tileSize;
  /**
   * 有素材就用素材的变体数，没有才回落到程序生成的张数。
   *
   * 素材通常只挑到一张：一张图铺满整张地图，远看就是同一个点状图案在重复，
   * 一眼假。所以单张素材要**镜像出变体**（左右 / 上下 / 对角）——
   * 无缝瓦片镜像之后依然无缝，代价是零，效果是重复感立刻降一个数量级。
   */
  const variants = {} as Record<Terrain, number>;
  for (const terrain of TERRAINS) {
    const supplied = (source.terrain?.[terrain] ?? []).filter((image) => inspectTile(image).ok).length;
    // 每个地形按"四邻接边缘掩码 × 每掩码几张"排版：
    // 掩码 16 种（哪几条边挨着别的地形），每掩码 2 张（原图 + 左右镜像）才有变化。
    const perMask = supplied > 1 ? Math.min(supplied, 4) : supplied === 1 ? 2 : 1;
    variants[terrain] = EDGE_MASKS * perMask;
  }
  const start = {} as Record<Terrain, number>;
  let cursor = 0;
  for (const terrain of TERRAINS) {
    start[terrain] = cursor;
    cursor += variants[terrain];
  }
  const total = cursor;
  // 道具已经从地形 atlas 里分出去了：它们在引擎里是 2×2 的 Sprite2D，
  // 不是 1 格瓦片（96px 的素材缩进 32px 格只剩 13px 宽，远看是个点）。
  const propStart = {} as Record<PropKind, number>;
  for (const kind of PROP_KINDS) propStart[kind] = 0;

  const width = total * tileSize;
  const height = tileSize;
  const rgba = Buffer.alloc(width * height * 4);

  const put = (x: number, y: number, r: number, g: number, b: number) => {
    const offset = (y * width + x) * 4;
    rgba[offset] = Math.max(0, Math.min(255, Math.round(r)));
    rgba[offset + 1] = Math.max(0, Math.min(255, Math.round(g)));
    rgba[offset + 2] = Math.max(0, Math.min(255, Math.round(b)));
    rgba[offset + 3] = 255;
  };

  const palette = resolvePalette(layout);

  for (const terrain of TERRAINS) {
    const base = hexToRgb(palette[terrain]);
    // 不可用的素材在这里就被挡掉：宁可退回色块，也不要一条黑杠铺满地图
    const supplied = (source.terrain?.[terrain] ?? []).filter((image) => inspectTile(image).ok);
    const perMask = variants[terrain] / EDGE_MASKS;
    for (let variant = 0; variant < variants[terrain]; variant += 1) {
      const mask = Math.floor(variant / perMask);
      const slot = variant % perMask;
      const originX = (start[terrain] + variant) * tileSize;
      if (supplied.length > 0) {
        // 素材瓦片：最近邻缩放，不插值——像素风插值会糊成一团。
        // 每掩码的第一张用原图，其余用镜像（无缝瓦片镜像后仍无缝）。
        const base = supplied[slot % supplied.length];
        const mirrored = slot === 0
          ? base
          : flipImage(base, MIRROR_MODES[(slot - 1) % MIRROR_MODES.length]);
        blitScaled(rgba, width, originX, 0, tileSize, tileSize, mirrored, false);
        applyEdgeShade(rgba, width, originX, 0, tileSize, mask);
        continue;
      }
      for (let y = 0; y < tileSize; y += 1) {
        for (let x = 0; x < tileSize; x += 1) {
          // 微噪声：±6 的明度抖动，远看是材质，近看不抢戏
          const grain = (hash(x, y, variant + 1) % 13) - 6;
          let [r, g, b] = base;

          if (terrain === 'water') {
            // 横向波纹：每 8 像素一条更亮的线，相位随变体错开
            const wave = (y + variant * 4) % 8 === 0;
            const band = wave ? 10 : 0;
            r += band + grain;
            g += band + grain;
            b += band + grain;
          } else if (terrain === 'road') {
            // 路面上一层浅色石子
            if (hash(x, y, 9) % 97 === 0) {
              r += 18;
              g += 18;
              b += 16;
            } else {
              r += grain;
              g += grain;
              b += grain;
            }
          } else if (terrain === 'green') {
            // 草：暗点当草丛，亮点当土
            const tuft = hash(x, y, 21) % 41 === 0 ? -16 : 0;
            r += grain + tuft;
            g += grain + tuft * 0.6;
            b += grain + tuft;
          } else if (terrain === 'plaza') {
            // 石板：每 8 像素一条缝
            const seam = x % 8 === 0 || y % 8 === 0 ? -14 : 0;
            r += grain + seam;
            g += grain + seam;
            b += grain + seam;
          } else if (terrain === 'sand') {
            // 沙滩：细颗粒 + 零星的贝壳亮点，不画条带（条带看起来像地毯）
            const shell = hash(x, y, 33) % 211 === 0 ? 26 : 0;
            r += grain + shell;
            g += grain + shell * 0.8;
            b += grain + shell * 0.5;
          } else if (terrain === 'rock') {
            // 崖壁：暗底 + 斜向裂缝 + 顶沿一道亮边（俯视图里这道边就是"高差"）
            const crack = (x + y * 3 + variant * 5) % 17 === 0 ? -22 : 0;
            const rim = y <= 1 ? 18 : 0;
            r += grain + crack + rim;
            g += grain + crack + rim;
            b += grain + crack + rim;
          } else if (terrain === 'wall') {
            // 城墙：错缝的石块，缝隙压暗
            const row = Math.floor(y / 8);
            const shifted = x + (row % 2 === 0 ? 0 : 4);
            const mortar = y % 8 === 0 || shifted % 8 === 0 ? -30 : 0;
            r += grain + mortar;
            g += grain + mortar;
            b += grain + mortar;
          } else {
            r += grain;
            g += grain;
            b += grain;
          }

          put(originX + x, y, r, g, b);
        }
      }
      applyEdgeShade(rgba, width, originX, 0, tileSize, mask);
    }
  }

  return { png: encodePng(width, height, rgba), tileSize, start, variants, propStart, total };
}

export interface PropAtlas {
  png: Buffer;
  /** 单格边长（= 2 × tileSize，道具按 2×2 格画） */
  cell: number;
  /** 每种道具在 atlas 里的列号 */
  start: Record<PropKind, number>;
}

/**
 * 道具图集：每种道具一格，格子的边长是 **2×tileSize**。
 *
 * 为什么不做成 1 格瓦片：素材里的物件是 96×96 的自然尺寸，塞进 32×32 的格子
 * 等比缩完只剩 13px 宽——不是"小一点"，是"看不出是什么"。给它 2×2 的框，
 * 底边对齐格底、向上溢出，才像长在地上。
 *
 * 程序画的图标（没有素材时）也走同一条路：32×32 逻辑画布最近邻放大到 2 格，
 * 所以两种来源在引擎里的尺寸与锚点完全一致。
 */
export function renderPropAtlas(layout: SceneLayout, source: TileSource = {}): PropAtlas {
  const tileSize = layout.tileSize;
  const cell = tileSize * 2;
  const start = {} as Record<PropKind, number>;
  PROP_KINDS.forEach((kind, index) => { start[kind] = index; });
  const width = cell * PROP_KINDS.length;
  const rgba = Buffer.alloc(width * cell * 4);

  for (const kind of PROP_KINDS) {
    const originX = start[kind] * cell;
    const supplied = source.props?.[kind];
    if (supplied) {
      // 等比 fit 进 2×2、底边对齐、水平居中——和导出时的 Sprite2D 锚点一致
      blitFit(rgba, width, originX, 0, cell, cell, supplied);
      continue;
    }
    // 程序图标不铺满 2×2：放大两倍会让路灯这种细高物件变成一根黄柱子。
    // 只给 1.5 格、底边对齐，视觉尺寸和不占地的感觉才和素材道具接近。
    const icon = drawPropIcon(kind, layout.palette);
    const box = Math.round(cell * 0.75);
    const offsetX = originX + Math.floor((cell - box) / 2);
    const offsetY = cell - box;
    for (let y = 0; y < box; y += 1) {
      for (let x = 0; x < box; x += 1) {
        const sx = Math.min(ICON - 1, Math.floor(x * ICON / box));
        const sy = Math.min(ICON - 1, Math.floor(y * ICON / box));
        const source4 = (sy * ICON + sx) * 4;
        const target = ((offsetY + y) * width + offsetX + x) * 4;
        rgba[target] = icon[source4];
        rgba[target + 1] = icon[source4 + 1];
        rgba[target + 2] = icon[source4 + 2];
        rgba[target + 3] = icon[source4 + 3];
      }
    }
  }
  return { png: encodePng(width, cell, rgba), cell, start };
}

/**
 * 灯光贴图：一张径向衰减的白色圆斑。
 *
 * PointLight2D 没有 texture 就什么都不画；Godot 官方示例里也是这么给的。
 * 128px、边缘衰减到 0，所以可见半径 = 64 × texture_scale。
 */
export function renderLightTexture(size = 128): Buffer {
  const rgba = Buffer.alloc(size * size * 4);
  const centre = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const distance = Math.hypot(x - centre, y - centre) / centre;
      const alpha = Math.max(0, 1 - distance) ** 1.4;
      const offset = (y * size + x) * 4;
      rgba[offset] = 255;
      rgba[offset + 1] = 255;
      rgba[offset + 2] = 255;
      rgba[offset + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

/** 道具图标的逻辑画布尺寸（放大到 tileSize 后仍然清晰）。 */
const ICON = 32;

/**
 * 画一个道具图标：透明底 + 具体物件。
 *
 * 这些图形只求"远看能认出来"：一棵树是绿冠 + 树干，一口井是灰环 + 水面，
 * 一盏灯是杆子 + 光点。真正的美术在 T1（真 tileset）里替换，
 * 但"有东西"和"什么都没有"是两回事——之前导出的城里没有任何道具，
 * 院子、广场、街边全是空的。
 */
function drawPropIcon(kind: PropKind, palette: SceneLayout['palette']): Buffer {
  const icon = Buffer.alloc(ICON * ICON * 4); // 全 0 = 全透明

  const set = (x: number, y: number, hex: string, alpha = 255) => {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || py < 0 || px >= ICON || py >= ICON) return;
    const [r, g, b] = hexToRgb(hex);
    const offset = (py * ICON + px) * 4;
    icon[offset] = r;
    icon[offset + 1] = g;
    icon[offset + 2] = b;
    icon[offset + 3] = alpha;
  };
  const box = (x: number, y: number, w: number, h: number, hex: string, alpha = 255) => {
    for (let dy = 0; dy < h; dy += 1) {
      for (let dx = 0; dx < w; dx += 1) set(x + dx, y + dy, hex, alpha);
    }
  };
  const disc = (cx: number, cy: number, radius: number, hex: string, alpha = 255) => {
    for (let dy = -radius; dy <= radius; dy += 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        if (dx * dx + dy * dy <= radius * radius) set(cx + dx, cy + dy, hex, alpha);
      }
    }
  };

  switch (kind) {
    case 'tree': {
      // 缩到 8px 时只剩"外轮廓 + 明暗"两件事能看清，
      // 所以边压暗、主体中间调、高光小一圈——高光画大了远看就成空心环
      const canopy = darken(palette.green, 0.34);
      box(15, 20, 3, 11, '#6b4a2f'); // 树干先画，树冠盖住上半截
      disc(16, 13, 13, darken(canopy, 0.3));
      disc(16, 13, 12, canopy);
      disc(12, 9, 4, mix(canopy, '#ffffff', 0.14));
      break;
    }
    case 'well': {
      disc(16, 18, 11, '#7c7c74');
      disc(16, 18, 8, '#4a4a44');
      disc(16, 18, 6, mix(palette.water, '#000000', 0.25));
      box(5, 7, 3, 12, '#6b5a44');
      box(24, 7, 3, 12, '#6b5a44');
      box(5, 6, 22, 2, '#8a6f4d');
      break;
    }
    case 'lamp': {
      disc(16, 10, 10, '#f2c14e', 45); // 光晕
      box(15, 10, 2, 18, '#4c4a45');
      disc(16, 9, 4, '#f2c14e');
      disc(16, 9, 2, '#fff6cf');
      break;
    }
    case 'crate': {
      box(8, 9, 16, 16, '#a9793f');
      box(8, 9, 16, 2, '#c08f52');
      box(8, 23, 16, 2, '#8a5f30');
      for (let i = 0; i < 16; i += 1) set(8 + i, 9 + i, '#8a5f30');
      break;
    }
    case 'sign': {
      box(15, 12, 2, 14, '#6b5a44');
      box(7, 4, 18, 11, '#8a6f4d');
      box(8, 7, 16, 1, mix(palette.ground, '#ffffff', 0.4));
      box(8, 11, 11, 1, mix(palette.ground, '#ffffff', 0.4));
      break;
    }
    case 'dock': {
      box(2, 12, 28, 8, '#8b5e3c');
      for (let x = 2; x < 30; x += 4) box(x, 12, 1, 8, '#6b4429');
      box(2, 12, 28, 1, '#a97a52');
      break;
    }
    case 'flower': {
      disc(16, 19, 9, darken(palette.green, 0.25));
      disc(11, 14, 3, '#e07aa8');
      disc(20, 15, 3, '#e07aa8');
      disc(16, 10, 3, '#f3a6c4');
      disc(16, 19, 2, '#f7d774');
      break;
    }
    default:
      break;
  }

  return icon;
}

/** TileSet 资源：一张 atlas + 每种地形一个瓦片。 */
export function tileSetResource(
  layout: SceneLayout,
  atlas: TileAtlas,
  textureRes = 'res://scene/tiles.png',
): string {
  const lines: string[] = [];
  lines.push('[gd_resource type="TileSet" load_steps=3 format=3]', '');
  lines.push(`[ext_resource type="Texture2D" path="${textureRes}" id="1_tiles"]`, '');
  lines.push('[sub_resource type="TileSetAtlasSource" id="tileset_source"]');
  lines.push('texture = ExtResource("1_tiles")');
  lines.push(`texture_region_size = Vector2i(${atlas.tileSize}, ${atlas.tileSize})`);
  // 只注册地形瓦片。道具是 props.png 上的 Sprite2D（透明底、2×2 格），不在
  // tiles.png 这张图集里；以前这里还按 propStart 补一遍，而 flat 导出拿不到
  // propStart，结果写了七行重复的 `0:0/0`——TileSet 里同一个坐标算重复定义，
  // 地编一打开调色板就看到七块叠在一起的"空气瓦片"。
  for (const terrain of TERRAINS) {
    for (let variant = 0; variant < atlas.variants[terrain]; variant += 1) {
      lines.push(`${atlas.start[terrain] + variant}:0/0 = 0`);
    }
  }
  lines.push('');
  lines.push('[resource]');
  lines.push(`tile_size = Vector2i(${atlas.tileSize}, ${atlas.tileSize})`);
  lines.push('sources/0 = SubResource("tileset_source")');
  return `${lines.join('\n')}\n`;
}

export interface TileCell {
  x: number;
  y: number;
  atlas: number;
}

export interface TileLayers {
  ground: TileCell[];
  roads: TileCell[];
  counts: Record<Terrain, number>;
}

/**
 * 从布局还原逐格地形。
 *
 * 布局里没有保留栅格（那会让 trace 膨胀 20 倍），所以这里按"地块 → 道路折线"
 * 重画一遍：先铺地块色，再按折线宽度覆盖道路。桥梁因此天然出现——
 * 道路画在水面之上。
 */
export function buildTileLayers(layout: SceneLayout, atlas: TileAtlas): TileLayers {
  const W = layout.bounds.width;
  const H = layout.bounds.height;
  const under = new Array<Terrain>(W * H).fill('ground');
  const roads = new Set<number>();

  const idx = (x: number, y: number) => y * W + x;
  const setUnder = (x: number, y: number, terrain: Terrain) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    under[idx(x, y)] = terrain;
  };

  for (const lot of layout.lots) {
    const terrain: Terrain | null = lot.kind === 'green'
      ? 'green'
      : lot.kind === 'plaza'
        ? 'plaza'
        : lot.kind === 'water'
          ? 'water'
          : null;
    if (!terrain) continue;
    for (let y = lot.rect.y; y < lot.rect.y + lot.rect.h; y += 1) {
      for (let x = lot.rect.x; x < lot.rect.x + lot.rect.w; x += 1) setUnder(x, y, terrain);
    }
  }

  // 岸线：挨着水的陆地铺一格沙。河、塘、海共用同一条规则——
  // 只要水边是"陆地色"，一眼就看得出这是岸，不会像水被裁了个直角。
  const isWater = (x: number, y: number) => under[idx(x, y)] === 'water';
  const sand: Array<[number, number]> = [];
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (under[idx(x, y)] === 'water') continue;
      if (isWater(x - 1, y) || isWater(x + 1, y) || isWater(x, y - 1) || isWater(x, y + 1)) {
        sand.push([x, y]);
      }
    }
  }
  for (const [x, y] of sand) setUnder(x, y, 'sand');

  const paintRects = (segments: Array<{ rect: { x: number; y: number; w: number; h: number } }>, terrain: Terrain) => {
    for (const { rect } of segments) {
      for (let y = rect.y; y < rect.y + rect.h; y += 1) {
        for (let x = rect.x; x < rect.x + rect.w; x += 1) setUnder(x, y, terrain);
      }
    }
  };
  paintRects(layout.walls, 'wall');
  paintRects(layout.cliffs, 'rock');

  const markRoad = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    roads.add(idx(x, y));
  };

  for (const road of layout.roads) {
    for (let i = 1; i < road.points.length; i += 1) {
      const [x1, y1] = road.points[i - 1];
      const [x2, y2] = road.points[i];
      if (x1 === x2) {
        const left = x1 - Math.floor((road.width - 1) / 2);
        for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y += 1) {
          for (let x = left; x < left + road.width; x += 1) markRoad(x, y);
        }
      } else {
        const top = y1 - Math.floor((road.width - 1) / 2);
        for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x += 1) {
          for (let y = top; y < top + road.width; y += 1) markRoad(x, y);
        }
      }
    }
  }

  /**
   * 这一格挨着几种别的地形（N=1 E=2 S=4 W=8）。
   * 地图外面当作"和自己一样"：不然整张图会有一圈假边界。
   */
  const maskOf = (inside: (x: number, y: number) => boolean, x: number, y: number): number => {
    let mask = 0;
    if (y > 0 && !inside(x, y - 1)) mask |= 1;
    if (x < W - 1 && !inside(x + 1, y)) mask |= 2;
    if (y < H - 1 && !inside(x, y + 1)) mask |= 4;
    if (x > 0 && !inside(x - 1, y)) mask |= 8;
    return mask;
  };

  const roadInside = (x: number, y: number): boolean => roads.has(idx(x, y));

  const atlasOf = (terrain: Terrain, x: number, y: number): number => {
    const perMask = Math.max(1, Math.round(atlas.variants[terrain] / EDGE_MASKS));
    // 路面是独立一层：它的边缘要看"邻居是不是也是路"，
    // 不能拿地面地形比——那样每一格路都成了四面边界，整条路变深色梯子。
    const mask = terrain === 'road'
      ? maskOf(roadInside, x, y)
      : maskOf((nx, ny) => under[idx(nx, ny)] === terrain, x, y);
    // 同一掩码内的变体由坐标散列决定：笔刷在交界处连成一条线，不会跳格
    const slot = perMask === 1 ? 0 : (x * 7 + y * 13) % perMask;
    return atlas.start[terrain] + mask * perMask + slot;
  };

  const counts: Record<Terrain, number> = {
    ground: 0,
    green: 0,
    road: 0,
    plaza: 0,
    water: 0,
    sand: 0,
    rock: 0,
    wall: 0,
  };
  const ground: TileCell[] = [];
  const roadCells: TileCell[] = [];
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const terrain = under[idx(x, y)];
      counts[terrain] += 1;
      ground.push({ x, y, atlas: atlasOf(terrain, x, y) });
      if (roads.has(idx(x, y))) {
        counts.road += 1;
        roadCells.push({ x, y, atlas: atlasOf('road', x, y) });
      }
    }
  }

  // 道具不在这两层里：它是 Props 节点下的 Sprite2D（2×2 格，见 renderPropAtlas）
  return { ground, roads: roadCells, counts };
}

/**
 * TileMapLayer 的 `tile_map_data`：2 字节版本号 + 每格 12 字节
 * （x, y, source_id, atlas_x, atlas_y, alternative，全部 uint16 小端）。
 * 这个格式是拿真实引擎写一遍再读回来核对的，不是猜的。
 */
export function encodeTileMapData(cells: TileCell[], sourceId = 0): string {
  const buffer = Buffer.alloc(2 + cells.length * 12);
  buffer.writeUInt16LE(0, 0);
  let offset = 2;
  for (const cell of cells) {
    buffer.writeUInt16LE(cell.x & 0xffff, offset);
    buffer.writeUInt16LE(cell.y & 0xffff, offset + 2);
    buffer.writeUInt16LE(sourceId, offset + 4);
    buffer.writeUInt16LE(cell.atlas, offset + 6);
    buffer.writeUInt16LE(0, offset + 8);
    buffer.writeUInt16LE(0, offset + 10);
    offset += 12;
  }
  return `PackedByteArray(${Array.from(buffer).join(', ')})`;
}
