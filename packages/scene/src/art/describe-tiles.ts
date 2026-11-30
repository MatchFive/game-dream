import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TERRAINS, type Terrain } from '../export/tiles.js';
import type { ImageDescriber } from './describe.js';

/** 一个地形瓦片的标签：模型说它看起来是什么。 */
export interface TileLabel {
  label: string;
  confidence?: number;
}

/**
 * 给**已有的** png 打标签，不重新挑图。
 *
 * 为什么不重跑挑选：挑选会换图。视觉已经调过一轮（plaza 特意从白大理石换成青灰长砖），
 * 为了补一个标签把这版换掉，等于用可审计性换掉已经认可的观感。
 * 标签问的是"这个文件现在看起来是什么"，所以对着文件问就够，不需要知道它从哪来。
 */
export async function describeTiles(options: {
  artDir: string;
  kitId: string;
  describer: ImageDescriber;
  /** 只描述这几项（默认全部已有 png 的地形） */
  only?: Terrain[];
  onProgress?: (event: { terrain: Terrain; label?: string; error?: string }) => void;
}): Promise<{ file: string; tiles: Partial<Record<Terrain, TileLabel>>; failed: Terrain[] }> {
  const kitDir = join(options.artDir, options.kitId);
  const tilesDir = join(kitDir, 'tiles');
  if (!existsSync(tilesDir)) {
    throw new Error(`no tiles imported for kit ${options.kitId}: ${tilesDir}`);
  }

  const file = join(kitDir, 'tiles.json');
  // 合并而不是覆盖：`--key plaza` 只补一个，其余标签要留着
  let existing: Partial<Record<Terrain, TileLabel>> = {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { tiles?: Partial<Record<Terrain, TileLabel>> };
    existing = raw.tiles ?? {};
  } catch {
    // 还没有这份文件
  }
  const tiles: Partial<Record<Terrain, TileLabel>> = { ...existing };
  const failed: Terrain[] = [];

  const targets = options.only && options.only.length > 0 ? options.only : TERRAINS;
  for (const terrain of targets) {
    const png = join(tilesDir, `${terrain}.png`);
    if (!existsSync(png)) continue;
    try {
      const raw = await options.describer.describe({
        imageBase64: readFileSync(png).toString('base64'),
        system: TILE_SYSTEM,
        user: TILE_USER,
        maxTokens: 400,
      });
      const label = parseTileLabel(raw);
      if (!label) {
        failed.push(terrain);
        options.onProgress?.({ terrain, error: '回答不是 JSON' });
        continue;
      }
      tiles[terrain] = label;
      options.onProgress?.({ terrain, label: label.label });
    } catch (error) {
      failed.push(terrain);
      options.onProgress?.({ terrain, error: error instanceof Error ? error.message : String(error) });
    }
  }

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ kitId: options.kitId, describedAt: new Date().toISOString(), tiles }, null, 2)}\n`,
    'utf8',
  );
  return { file, tiles, failed };
}

/**
 * 刻意**不告诉**模型这块瓦片是哪个地形。
 *
 * 说了就等于让它照着答案说（问"这是地面吗"当然答"是"），
 * 而 `verify` 要判的正是"标称 ground 的这张图，独立看是不是真像地面"。
 */
const TILE_SYSTEM = [
  'You label a single seamless 2D game terrain tile.',
  'Describe the surface material as it appears: earth, stone paving, cobble, grass, water, sand, brick, rock, moss, wood.',
  'Do not guess what a game would use it for. Do not mention tiles, grids or games.',
].join('\n');

const TILE_USER = [
  'Describe this tile surface in one short Chinese phrase (4-12 characters),',
  'e.g. 夯实黄土铺地 / 青灰长砖铺地 / 浅色石板路 / 深绿草地 / 浑浊水面.',
  'Answer with JSON only, no prose, no code fences:',
  '{"label": "...", "confidence": 0.0-1.0}',
].join('\n');

/** 模型经常包 ```json 或加一句解释；抓第一个 JSON 对象即可。 */
function parseTileLabel(raw: string): TileLabel | undefined {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[0]) as { label?: unknown; confidence?: unknown };
    const label = typeof parsed.label === 'string' ? parsed.label.trim() : '';
    if (!label) return undefined;
    const confidence = typeof parsed.confidence === 'number' ? parsed.confidence : undefined;
    return { label, confidence };
  } catch {
    return undefined;
  }
}
