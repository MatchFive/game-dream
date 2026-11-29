import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Kit } from '../schema.js';
import { inspectTile, TERRAINS, type Terrain, type TileImage } from '../export/tiles.js';
import type { TilePicks } from '../export/tiles-import.js';
import { decodePngImage } from './slice-sheet.js';

/**
 * 素材体检：现在这套 kit 到底在用什么图。
 *
 * 为什么需要它：亮度、尺寸、透明度这些能被自动挡掉，但"语义对不对"挡不住——
 * 视觉模型把灰石头当水面挑进来，亮度合格、能平铺、能过所有闸门，
 * 只是水乡里没有水。这类错只能靠"把选了哪张、模型当时怎么说的"摆出来给人看。
 *
 * 一次不调模型：全部读本地文件 + 选取表。
 */

export interface ArtCheck {
  /** `terrain:water` / `prefab:tavern` */
  subject: string;
  /** 实际用的文件（相对 kit 目录） */
  used: string | null;
  label?: string;
  confidence?: number;
  /** 尺寸、亮度、哈希前 8 位这类硬信息 */
  detail: string;
  problems: string[];
}

export interface ArtReport {
  checks: ArtCheck[];
  problems: number;
}

/** 每种地形"应该"出现的词。缺词不代表错，只在少数高风险地形上报警。 */
const TERRAIN_WORDS: Record<Terrain, string[]> = {
  ground: ['土', '地', '泥', '沙', '草', 'ground', 'dirt', 'earth'],
  road: ['路', '道', '砖', '石', 'board', 'path', 'road', 'cobble'],
  plaza: ['板', '砖', '石', '台', '广场', 'plaza', 'paving', 'marble'],
  green: ['草', '苔', '绿', '植被', 'grass', 'moss', 'green'],
  water: ['水', '河', '湖', '海', '塘', '溪', '波', 'water', 'river', 'pond', 'lake', 'sea'],
  sand: ['沙', '滩', '岸', 'sand', 'beach', 'shore'],
  rock: ['岩', '石', '崖', 'rock', 'cliff', 'stone'],
  wall: ['墙', '砖', '石', '垣', 'wall', 'brick'],
};

/**
 * 这几种地形"意思错"的概率最高，值得报警：
 * 水和草是颜色特征明显的材质，模型容易拿"灰蓝色石板"当水；
 * 墙则是"深色=阴影"的高发区。
 */
const STRICT_TERRAINS: Terrain[] = ['water', 'green', 'wall', 'sand', 'rock'];

export function inspectKitArt(options: {
  artDir: string;
  kit: Kit;
  picks?: TilePicks;
  /** apply 写下的 prefab 选取表（谁用了哪张精灵） */
  prefabPicks?: Array<{ prefab: string; sprite: string; label?: string }>;
}): ArtReport {
  const { kit } = options;
  const kitDir = join(options.artDir, kit.id);
  const checks: ArtCheck[] = [];
  const problems: string[] = [];

  // 地形：文件在不在、能不能用、语义对不对
  for (const terrain of TERRAINS) {
    const file = join(kitDir, 'tiles', `${terrain}.png`);
    const pick = options.picks?.terrain?.[terrain]?.[0];
    if (!existsSync(file)) {
      checks.push({
        subject: `terrain:${terrain}`,
        used: null,
        label: pick?.label,
        detail: '没有素材，导出时用调色板色块',
        problems: [],
      });
      continue;
    }
    const image = decodePngImage(readFileSync(file));
    const verdict = inspectTile(image);
    const luma = meanLuma(image);
    const label = pick?.label;
    const localProblems: string[] = [];
    if (!verdict.ok) localProblems.push(verdict.reason ?? '不可用');
    if (label && STRICT_TERRAINS.includes(terrain)) {
      const words = TERRAIN_WORDS[terrain];
      const hit = words.some((word) => label.toLowerCase().includes(word.toLowerCase()));
      if (!hit) localProblems.push(`标签「${label}」不像 ${terrain}`);
    }
    checks.push({
      subject: `terrain:${terrain}`,
      used: `tiles/${terrain}.png`,
      label,
      confidence: pick?.confidence,
      detail: `${image.width}×${image.height}px · 亮度 ${Math.round(luma)}`,
      problems: localProblems,
    });
    problems.push(...localProblems.map((problem) => `${terrain}: ${problem}`));
  }

  // prefab：文件在不在、有没有两栋房共用同一张立绘
  const hashed = new Map<string, string>();
  for (const prefab of kit.prefabs) {
    const file = join(kitDir, `${prefab.id}.png`);
    const pick = options.prefabPicks?.find((item) => item.prefab === prefab.id);
    if (!existsSync(file)) {
      checks.push({
        subject: `prefab:${prefab.id}`,
        used: null,
        label: pick?.label,
        detail: '没有立绘，导出时用色块',
        problems: [],
      });
      continue;
    }
    const bytes = readFileSync(file);
    const image = decodePngImage(bytes);
    // 立绘是"贴在地上的一张图"，天然有大片透明（屋檐下、柱子间）。
    // 地形的"必须铺满"规则套上来会全员误报，这里只判"有没有内容"和亮度。
    const verdict = inspectSprite(image);
    const hash = createHash('sha1').update(bytes).digest('hex').slice(0, 8);
    const localProblems: string[] = [];
    if (!verdict.ok) localProblems.push(verdict.reason ?? '不可用');
    const twin = hashed.get(hash);
    if (twin) localProblems.push(`和 ${twin} 用了同一张图`);
    else hashed.set(hash, prefab.id);
    checks.push({
      subject: `prefab:${prefab.id}`,
      used: `${prefab.id}.png`,
      label: pick?.label,
      detail: `${image.width}×${image.height}px · 亮度 ${Math.round(meanLuma(image))} · ${hash}`,
      problems: localProblems,
    });
    problems.push(...localProblems.map((problem) => `${prefab.id}: ${problem}`));
  }

  return { checks, problems: problems.length };
}

/** 立绘版的可用性判断：不要求和地形一样铺满，只要求有东西且有明暗。 */
function inspectSprite(image: TileImage): { ok: boolean; reason?: string } {
  const total = image.width * image.height;
  if (total <= 0) return { ok: false, reason: '空图' };
  let opaque = 0;
  let luma = 0;
  for (let i = 0; i < total; i += 1) {
    const offset = i * 4;
    if (image.data[offset + 3] < 16) continue;
    opaque += 1;
    luma += 0.299 * image.data[offset] + 0.587 * image.data[offset + 1] + 0.114 * image.data[offset + 2];
  }
  if (opaque / total < 0.05) return { ok: false, reason: '几乎是空的' };
  const mean = luma / Math.max(1, opaque);
  if (mean < 18) return { ok: false, reason: `太暗（亮度 ${Math.round(mean)}）` };
  return { ok: true };
}

function meanLuma(image: { width: number; height: number; data: Uint8Array }): number {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < image.width * image.height; i += 1) {
    const offset = i * 4;
    if (image.data[offset + 3] < 16) continue;
    sum += 0.299 * image.data[offset] + 0.587 * image.data[offset + 1] + 0.114 * image.data[offset + 2];
    count += 1;
  }
  return count === 0 ? 0 : sum / count;
}

/** `scene assets verify` 的文本输出：一屏看完"这套素材现在长什么样"。 */
export function formatArtReport(report: ArtReport, kitId: string): string[] {
  const lines = [`Kit ${kitId} — ${report.checks.length} 项，${report.problems} 个问题`];
  const terrains = report.checks.filter((check) => check.subject.startsWith('terrain:'));
  const prefabs = report.checks.filter((check) => check.subject.startsWith('prefab:'));
  lines.push('', '地形：');
  for (const check of terrains) {
    const mark = check.problems.length > 0 ? '!' : check.used ? '✓' : '·';
    const label = check.label ? `「${check.label}」` : '';
    const conf = check.confidence === undefined ? '' : ` conf ${check.confidence}`;
    lines.push(`  ${mark} ${check.subject.replace('terrain:', '').padEnd(7)} ${label}${conf} ${check.detail}`);
    for (const problem of check.problems) lines.push(`      ! ${problem}`);
  }
  lines.push('', 'prefab：');
  for (const check of prefabs) {
    const mark = check.problems.length > 0 ? '!' : check.used ? '✓' : '·';
    lines.push(`  ${mark} ${check.subject.replace('prefab:', '').padEnd(14)} ${check.label ?? ''} ${check.detail}`);
    for (const problem of check.problems) lines.push(`      ! ${problem}`);
  }
  return lines;
}

/** 读 apply 写的 prefab 选取表；没有就返回空（旧产物没有这份记录）。 */
export function readPrefabPicks(file: string): Array<{ prefab: string; sprite: string; label?: string }> {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      picks?: Array<{ prefab: string; sprite: string; label?: string }>;
    };
    return raw.picks ?? [];
  } catch {
    return [];
  }
}

export function listArtFiles(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
