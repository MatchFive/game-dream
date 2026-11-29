import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { formatArtReport, inspectKitArt } from '../src/art/verify.js';
import { villageEuroKit } from '../src/kits.js';

/** 造一张纯色 PNG；alpha<16 的部分就是透明。 */
function tile(size: number, rgb: [number, number, number], alpha = 255): Buffer {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < size * size; i += 1) {
    png.data[i * 4] = rgb[0];
    png.data[i * 4 + 1] = rgb[1];
    png.data[i * 4 + 2] = rgb[2];
    png.data[i * 4 + 3] = alpha;
  }
  return PNG.sync.write(png);
}

/** 只有左上角 1/4 有内容的立绘：大片透明是正常的。 */
function sprite(size: number): Buffer {
  const png = new PNG({ width: size, height: size });
  png.data.fill(0);
  for (let y = 0; y < size / 2; y += 1) {
    for (let x = 0; x < size / 2; x += 1) {
      const offset = (y * size + x) * 4;
      png.data[offset] = 130;
      png.data[offset + 1] = 110;
      png.data[offset + 2] = 90;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

describe('art verify', () => {
  it('flags a terrain whose label does not match what it claims to be', () => {
    // 现场：水面挑到"灰石板路"。亮度合格、能平铺，全靠标签才看得出来不对。
    const art = mkdtempSync(join(tmpdir(), 'gamedream verify art '));
    const dir = join(art, villageEuroKit.id, 'tiles');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'water.png'), tile(32, [150, 150, 150]));
    const report = inspectKitArt({
      artDir: art,
      kit: villageEuroKit,
      picks: {
        kitId: villageEuroKit.id,
        terrain: { water: [{ file: 'x.png', cell: [0, 0], label: '灰石板路', confidence: 0.9 }] },
      },
    });
    const water = report.checks.find((check) => check.subject === 'terrain:water');
    expect(water?.problems.join(' ')).toContain('不像 water');
    expect(report.problems).toBeGreaterThan(0);
  });

  it('does not complain about transparent corners on building sprites', () => {
    // 立绘天然有大片透明（屋檐下、柱子间）；用地形那条"必须铺满"的规则会全员误报。
    const art = mkdtempSync(join(tmpdir(), 'gamedream verify sprites '));
    const kitDir = join(art, villageEuroKit.id);
    mkdirSync(kitDir, { recursive: true });
    for (const prefab of villageEuroKit.prefabs) {
      writeFileSync(join(kitDir, `${prefab.id}.png`), sprite(64));
    }
    const report = inspectKitArt({ artDir: art, kit: villageEuroKit });
    const sprites = report.checks.filter((check) => check.subject.startsWith('prefab:'));
    expect(sprites.every((check) => check.used)).toBe(true);
    // 同一张图被多栋楼共用要被点出来（"每栋房都长一样"）：
    // 第一个用它的不报，后面重复的都要报
    expect(sprites.some((check) => check.problems.join(' ').includes('同一张图'))).toBe(true);
    expect(sprites.some((check) => check.problems.some((problem) => problem.includes('透出底')))).toBe(false);
  });

  it('renders a readable report', () => {
    const art = mkdtempSync(join(tmpdir(), 'gamedream verify text '));
    mkdirSync(join(art, villageEuroKit.id, 'tiles'), { recursive: true });
    writeFileSync(join(art, villageEuroKit.id, 'tiles', 'ground.png'), tile(32, [140, 120, 90]));
    const report = inspectKitArt({ artDir: art, kit: villageEuroKit });
    const text = formatArtReport(report, villageEuroKit.id).join('\n');
    expect(text).toContain('地形：');
    expect(text).toContain('ground');
    expect(text).toContain('prefab：');
  });
});
