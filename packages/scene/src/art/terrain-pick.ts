import { z } from 'zod';
import { contactSheet, encodePngImage, type Png, type Sprite } from './slice-sheet.js';
import { TERRAINS, type Terrain } from '../export/tiles.js';
import type { TilePicks } from '../export/tiles-import.js';
import type { ImageDescriber } from './describe.js';

/**
 * 地形语义：模型要按这些 key 回答，所以每个 key 必须有一句**看得见的描述**。
 * 不写"ground"这种抽象词——它不是给程序员看的，是给一个看图的人看的。
 */
export const TERRAIN_BRIEFS: Record<Terrain, string> = {
  ground: 'the default bare earth / dirt floor of an open area (not a road, not grass)',
  green: 'grass, meadow or moss — anything that reads as living ground cover',
  road: 'a walked-on surface that reads as a street: cobbles, flagstones, packed dirt path',
  plaza: 'formal paving of a square: large cut stone slabs, patterned brickwork',
  water: 'a water surface: river, pond, sea (ripples, waves, foam)',
  sand: 'beach or desert sand (fine grain, pale, no paving seams)',
  rock: 'bare rock or cliff face (no flat top surface)',
  wall: 'a vertical masonry wall face: city wall, stone blocks with mortar',
};

export const terrainPickSchema = z.object({
  index: z.number().int().min(0),
  key: z.enum(TERRAINS as [Terrain, ...Terrain[]]),
  label: z.string().min(1).max(30),
  confidence: z.number().min(0).max(1).default(0.5),
});

export const terrainPickBatchSchema = z.object({
  terrain: z.array(terrainPickSchema),
});

export type TerrainPick = z.infer<typeof terrainPickSchema>;

export const TERRAIN_SYSTEM_PROMPT = `You are cataloguing tileset sheets for a top-down 2D game.
The image is a grid of equal-sized cells cut from ONE sheet; each cell has a small dark number in its top-left corner.
Decide which cells could serve as which terrain type. Return exactly one JSON object:
{ "terrain": [ { "index": number, "key": string, "label": string, "confidence": number } ] }

Terrain keys and what they mean:
${Object.entries(TERRAIN_BRIEFS).map(([key, brief]) => `- ${key}: ${brief}`).join('\n')}

Rules:
- "index" MUST be a number printed on a cell you can actually see.
- Only report a cell when it genuinely reads as that terrain. Skip cells that are roof tiles, wallpaper,
  furniture, water pumps, decorative borders, or plain empty margins — those are not ground.
- A cell may be reported at most twice (e.g. cobbles can be both "road" and "plaza"); prefer one key.
- "label" is a short Chinese name a level designer would use, e.g. "规整青砖铺地", "草地".
- "confidence" reflects how unambiguous the texture is.
- If the sheet has nothing usable, return { "terrain": [] }.`;

/** 一张图集按固定网格摊开（A 层图块是规整网格，不走连通域）。 */
export interface TerrainCell extends Sprite {
  /** [行, 列] */
  cell: [number, number];
}

export function sliceCells(png: Png, cellSize = 96): TerrainCell[] {
  const cols = Math.floor(png.width / cellSize);
  const rows = Math.floor(png.height / cellSize);
  const cells: TerrainCell[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      cells.push({
        index: cells.length,
        x: col * cellSize,
        y: row * cellSize,
        w: cellSize,
        h: cellSize,
        area: cellSize * cellSize,
        cell: [row, col],
      });
    }
  }
  return cells;
}

/**
 * 从「模型挑中的格子」到「实际取哪 32×32」。
 *
 * 这是格式知识，不是品味：A2 图块的单元由 2×2 个 48px 子块拼成，
 * 上半是 autotile 的四个方向、下半才是本体纹理。整格缩放会得到"一半棕一半灰"的条纹，
 * 所以取下半那块。A4（墙面）没有这个结构，取中央。
 */
export function cellWindow(file: string, cellSize: number, tileSize: number): { at: [number, number]; radius: number } {
  const isA2 = /A2/i.test(file);
  const half = cellSize / 2;
  if (isA2) {
    // 下半格的中央：y 落在 [half, cellSize)，再往里收一点避开接缝
    const y = half + (cellSize - half) / 2;
    return { at: [half, y], radius: Math.max(4, Math.min(half, cellSize - half) / 2 - tileSize / 4) };
  }
  return { at: [cellSize / 2, cellSize / 2], radius: Math.max(4, cellSize / 4) };
}

/**
 * 挑中的窗口能不能真的当地面用。
 *
 * 模型偶尔会指到一块"看起来像水"的格子，实际取出来是纯黑/全透明——它在缩略图上
 * 被别的颜色蒙住了，或者那是图集的空白边。这类判断不需要品味，只需要一条硬规则：
 * 平均亮度太低（黑块）、平均不透明度太低（空）、或有大量死像素，就换下一个候选。
 */
export function windowUsable(png: Png, window: { x: number; y: number; w: number; h: number }): boolean {
  let sum = 0;
  let alpha = 0;
  let count = 0;
  for (let y = window.y; y < window.y + window.h; y += 1) {
    for (let x = window.x; x < window.x + window.w; x += 1) {
      const o = (y * png.width + x) * 4;
      const a = png.data[o + 3];
      sum += (png.data[o] + png.data[o + 1] + png.data[o + 2]) / 3 * (a / 255);
      alpha += a;
      count += 1;
    }
  }
  if (count === 0) return false;
  const meanLuma = sum / count;
  const meanAlpha = alpha / count;
  return meanAlpha > 64 && meanLuma > 12;
}

/** 一块图的平均色（忽略透明像素）。 */
export interface ColorProfile {
  /** 色相 0..360 */
  h: number;
  /** 饱和度 0..1 */
  s: number;
  /** 明度 0..1 */
  l: number;
  /** 参与统计的不透明像素数 */
  pixels: number;
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return { h, s, l };
}

/**
 * 算一块区域的平均色。
 *
 * 只统计不透明像素：建筑立绘四周是大片透明，算进去会把平均色拉向黑，
 * 后面所有"色调是否协调"的判断就都失真了。
 */
export function colorProfile(png: Png, box?: { x: number; y: number; w: number; h: number }): ColorProfile {
  const area = box ?? { x: 0, y: 0, w: png.width, h: png.height };
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = area.y; y < area.y + area.h; y += 1) {
    for (let x = area.x; x < area.x + area.w; x += 1) {
      const o = (y * png.width + x) * 4;
      if (png.data[o + 3] < 64) continue;
      r += png.data[o];
      g += png.data[o + 1];
      b += png.data[o + 2];
      count += 1;
    }
  }
  if (count === 0) return { h: 0, s: 0, l: 0, pixels: 0 };
  const hsl = rgbToHsl(r / count, g / count, b / count);
  return { ...hsl, pixels: count };
}

/**
 * 候选瓦片和这套美术"搭不搭"。
 *
 * 只看模型置信度是不够的：亮橙色龟裂土确实是"土地"，置信度 0.98，但摆在黛瓦木构旁边
 * 像两个游戏。这里用候选的平均色和参考图（这套 kit 的建筑立绘）比三点：
 *
 * - 色相差太远 → 扣分（橙 vs 灰蓝）
 * - 比参考图更艳 → 扣分（地面不该比房子还抓眼）
 * - 比参考图亮太多 → 扣分（大面积地表抢视线）
 *
 * 不追求"同色"，追求"不打架"：土、草、石本来就该有差别，所以是软扣分，
 * 只在模型给的置信度接近时才改变排名。
 */
export function harmonyScore(candidate: ColorProfile, reference: ColorProfile): number {
  if (candidate.pixels === 0 || reference.pixels === 0) return 0.5;
  const hueGap = Math.abs(candidate.h - reference.h);
  const hueDistance = Math.min(hueGap, 360 - hueGap) / 180; // 0..1
  const saturationExcess = Math.max(0, candidate.s - reference.s - 0.15);
  const lightnessExcess = Math.max(0, candidate.l - reference.l * 1.2);
  const penalty = hueDistance * 0.55 + saturationExcess * 0.3 + lightnessExcess * 0.35;
  return Math.max(0, Math.min(1, 1 - penalty));
}

export interface TerrainPickResult {
  picks: TilePicks;
  /** 每种地形最后选中了哪一格（null = 这张图集里没有） */
  chosen: Partial<Record<Terrain, { file: string; cell: [number, number]; label: string; confidence: number; harmony: number }>>;
  /** 模型对每张图集的原话，便于事后核对 */
  perSheet: Array<{ file: string; picks: TerrainPick[] }>;
  /** 被硬规则刷掉的候选（"看着像黑块/空白"），便于解释为什么某个地形缺失 */
  rejected: Partial<Record<Terrain, Array<{ file: string; cell: [number, number]; label: string; reason: string }>>>;
  /**
   * 重试后仍失败的批次（模型超时 / 返回非 JSON）。
   * 以前一次超时会把整次导入打断——`--key wall` 反复卡在这里；
   * 现在失败的批次跳过并计数，能挑到的照常落盘。
   */
  failedBatches: number;
}

/** 一次看多少个格子：48 格一口气判断会让模型把预算全花在思考上（正文为空）。 */
const CELL_BATCH = 16;

export interface PickTerrainOptions {
  /** 目标美术风格（kit.style）。用来排除明显违和的材质，比如古镇里的现代沥青路面。 */
  style?: string;
  /**
   * 风格参考图（通常是这套 kit 的建筑立绘）。
   *
   * 只判"这是不是土地"不够：亮橙色龟裂土也是土，但和黛瓦木构摆在一起像两个游戏。
   * 给一张参考图，模型才有依据判断"色调搭不搭"。
   */
  reference?: Png;
  /** 待选的图集（文件名 + 解码后的图） */
  sheets: Array<{ file: string; png: Png }>;
  describer: ImageDescriber;
  /** 要挑哪几种地形，默认全部 */
  terrains?: Terrain[];
  cellSize?: number;
  tileSize?: number;
  kitId: string;
  /** 图集之间的并发度，默认 3 */
  concurrency?: number;
  onProgress?: (event: { file: string; done: number; total: number; picks: TerrainPick[] }) => void;
}

/**
 * 让视觉模型从 A 层图块里挑地形。
 *
 * 为什么不是"看图猜坐标"：A 层图集是 8×6 的网格，一格里可能是草地、下一格是同色的墙纸，
 * 逐格问人不可行、让人写死坐标又不可复现。所以交给模型按语义挑，
 * 我们只负责把"格子"换成"能平铺的 32×32 窗口"（格式知识，见 `cellWindow`）。
 */
/**
 * 一次模型调用失败不该毁掉整次挑图。
 *
 * 现场：`--key wall` 连着三次跑到超时——某一张表的某一批响应超过 120s，
 * AgentError 直接抛穿整个流程，前面 7 张表挑好的东西一个都没落盘。
 * 现在每批重试一次，仍失败就跳过并计数，交给调用方一并报出来。
 */
async function describeWithRetry<T>(run: () => Promise<T>, attempts = 2): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await run();
    } catch {
      // 超时 / 5xx / 空响应都在这里吞掉，重试或放弃
    }
  }
  return null;
}

export async function pickTerrain(options: PickTerrainOptions): Promise<TerrainPickResult> {
  const cellSize = options.cellSize ?? 96;
  const tileSize = options.tileSize ?? 32;
  const wanted = options.terrains ?? TERRAINS;
  const perSheet: TerrainPickResult['perSheet'] = [];
  /** 重试后仍失败的批次数：不再打断整次导入，但要能报出来 */
  let failedBatches = 0;
  const candidates = new Map<Terrain, Array<{ file: string; cell: [number, number]; label: string; confidence: number }>>();

  const processSheet = async (sheet: { file: string; png: Png }): Promise<{ file: string; picks: TerrainPick[] }> => {
    const cells = sliceCells(sheet.png, cellSize);
    const found: TerrainPick[] = [];
    for (let start = 0; start < cells.length; start += CELL_BATCH) {
      const chunk = cells.slice(start, start + CELL_BATCH);
      // 拼版只画这一批，但编号沿用整张表的 index——模型看到几号就是几号
      const sheetPng = contactSheet(sheet.png, chunk, { cols: 8, cell: 132 });
      const response = await describeWithRetry(() => options.describer.describe({
        imageBase64: encodePngImage(sheetPng).toString('base64'),
        reference: options.reference ? encodePngImage(options.reference).toString('base64') : undefined,
        system: TERRAIN_SYSTEM_PROMPT,
        user: [
          `Sheet: ${sheet.file}`,
          `The contact sheet shows these cells only: ${chunk.map((cell) => cell.index).join(', ')}.`,
          `Only answer with these keys: ${wanted.join(', ')}. Report at most 4 cells.`,
          options.style
            ? `This pack targets the "${options.style}" art style: skip surfaces that clash with it (modern asphalt, sci-fi panels, indoor carpet).`
            : '',
          options.reference
            ? 'The second image is the style reference (buildings from this kit). Prefer surfaces whose tone and saturation sit well next to it; avoid colours that would fight it.'
            : '',
        ].filter(Boolean).join('\n'),
        maxTokens: 8000,
      }));
      if (response === null) {
        failedBatches += 1;
        continue;
      }
      try {
        const open = response.indexOf('{');
        const close = response.lastIndexOf('}');
        if (open < 0 || close <= open) continue;
        const parsed = terrainPickBatchSchema.parse(JSON.parse(response.slice(open, close + 1))).terrain;
        // 只收这一批的编号：模型偶尔会回上一批的数字
        found.push(...parsed.filter((pick) => chunk.some((cell) => cell.index === pick.index)));
      } catch {
        // 一批解析失败不该毁掉整张表：继续下一批，其余图集也继续
      }
    }
    const valid = found.filter((pick) => wanted.includes(pick.key));
    options.onProgress?.({
      file: sheet.file,
      done: perSheet.length,
      total: options.sheets.length,
      picks: valid,
    });
    return { file: sheet.file, picks: valid };
  };

  // 图集之间并发：一张 8×6 的表要问 3 次，8 张串行会跑上十分钟。
  // 并发度默认 3——再多容易撞上服务端限流，反而更慢。
  const limit = Math.max(1, options.concurrency ?? 3);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < options.sheets.length) {
      const sheet = options.sheets[cursor];
      cursor += 1;
      const result = await processSheet(sheet);
      perSheet.push({ file: result.file, picks: result.picks });
      for (const pick of result.picks) {
        const cells = sliceCells(sheet.png, cellSize);
        const cell = cells[pick.index];
        const list = candidates.get(pick.key) ?? [];
        list.push({ file: sheet.file, cell: cell.cell, label: pick.label, confidence: pick.confidence });
        candidates.set(pick.key, list);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, options.sheets.length) }, worker));

  const byFile = new Map(options.sheets.map((sheet) => [sheet.file, sheet.png]));
  // 参考图的平均色只算一次：它是"这套美术大概长什么样"的基准
  const referenceProfile = options.reference ? colorProfile(options.reference) : null;
  const picks: TilePicks = { kitId: options.kitId, cellSize, terrain: {} };
  const chosen: TerrainPickResult['chosen'] = {};
  const rejected: TerrainPickResult['rejected'] = {};
  for (const key of wanted) {
    const list = candidates.get(key);
    if (!list || list.length === 0) continue;
    // 综合分：置信度为主、和参考图的色调协调为辅。这样"模型很确定但很刺眼"的候选
    // 会被"模型也确定、又不打架"的候选挤下去；协调度只是软扣分，不会让地面全变同色。
    const scored = list.map((candidate) => {
      const png = byFile.get(candidate.file);
      const window = cellWindow(candidate.file, cellSize, tileSize);
      const box = {
        x: candidate.cell[1] * cellSize + Math.round(window.at[0] - tileSize / 2),
        y: candidate.cell[0] * cellSize + Math.round(window.at[1] - tileSize / 2),
        w: tileSize,
        h: tileSize,
      };
      const harmony = png && referenceProfile
        ? harmonyScore(colorProfile(png, box), referenceProfile)
        : 0.5;
      return { ...candidate, harmony, box };
    });
    const ranked = scored.sort((a, b) => {
      const scoreA = a.confidence * 0.65 + a.harmony * 0.35;
      const scoreB = b.confidence * 0.65 + b.harmony * 0.35;
      if (Math.abs(scoreA - scoreB) > 0.005) return scoreB - scoreA;
      return a.file < b.file ? -1 : a.file > b.file ? 1 : a.cell[0] - b.cell[0] || a.cell[1] - b.cell[1];
    });
    // 跳过"看着像、取出来是黑块/空白"的候选
    const usable = ranked.find((candidate) => {
      const png = byFile.get(candidate.file);
      if (!png) return false;
      const ok = windowUsable(png, candidate.box);
      if (!ok) (rejected[key] ??= []).push({ ...candidate, reason: 'too dark or transparent' });
      return ok;
    });
    if (!usable) continue;
    const window = cellWindow(usable.file, cellSize, tileSize);
    picks.terrain![key] = [{
      file: usable.file,
      cell: usable.cell,
      at: window.at,
      radius: window.radius,
      // 记下模型的原话：verify 要用它判断语义，只看亮度和尺寸查不出"灰石头当水面"
      label: usable.label,
      confidence: usable.confidence,
      harmony: usable.harmony,
    }];
    chosen[key] = usable;
  }
  return { picks, chosen, perSheet, rejected, failedBatches };
}
