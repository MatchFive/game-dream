import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import {
  cellWindow,
  pickTerrain,
  sliceCells,
  windowUsable,
  TERRAIN_SYSTEM_PROMPT,
} from '../src/art/terrain-pick.js';
import type { ImageDescriber } from '../src/art/describe.js';

/** 96 的 2×2 格图集：左上草地、右上黑块、左下土、右下空（全透明）。 */
function sheet(): { width: number; height: number; data: Buffer } {
  const png = new PNG({ width: 192, height: 192 });
  png.data.fill(0);
  const paint = (x0: number, y0: number, rgb: [number, number, number] | null) => {
    for (let y = y0; y < y0 + 96; y += 1) {
      for (let x = x0; x < x0 + 96; x += 1) {
        const o = (y * png.width + x) * 4;
        if (!rgb) continue;
        png.data[o] = rgb[0];
        png.data[o + 1] = rgb[1];
        png.data[o + 2] = rgb[2];
        png.data[o + 3] = 255;
      }
    }
  };
  paint(0, 0, [90, 140, 70]); // 0：草地
  paint(96, 0, [4, 4, 4]); // 1：黑块（看着像图，实际不能当地面）
  paint(0, 96, [150, 120, 80]); // 2：土地
  paint(96, 96, null); // 3：全透明
  return { width: png.width, height: png.height, data: png.data };
}

describe('terrain cells', () => {
  it('cuts a regular grid, not connected blobs', () => {
    const cells = sliceCells(sheet(), 96);
    expect(cells).toHaveLength(4);
    // 相邻格紧贴在一起也是 4 块：A 层图块必须按网格切，连通域会把整张图连成一块
    expect(cells[1]).toMatchObject({ cell: [0, 1], x: 96, y: 0, w: 96, h: 96 });
    expect(cells[3]).toMatchObject({ cell: [1, 1], x: 96, y: 96 });
  });

  it('looks at the lower half of an A2 cell and the centre of anything else', () => {
    // A2 的单元上半是 autotile 四角、下半才是本体纹理
    const a2 = cellWindow('Tile_A2-1 (2).png', 96, 32);
    expect(a2.at[1]).toBeGreaterThan(48);
    const a4 = cellWindow('Auto-tile-A4-Walls-1.png', 96, 32);
    expect(a4.at).toEqual([48, 48]);
  });

  it('rejects windows that are black or transparent', () => {
    const png = sheet();
    expect(windowUsable(png, { x: 96, y: 0, w: 32, h: 32 })).toBe(false); // 黑块
    expect(windowUsable(png, { x: 120, y: 120, w: 32, h: 32 })).toBe(false); // 空
    expect(windowUsable(png, { x: 20, y: 20, w: 32, h: 32 })).toBe(true); // 草
  });
});

/** 假视觉模型：说"第 1 格是草、第 2 格是地"，并记下被问到的提示词。 */
class FakeDescriber implements ImageDescriber {
  readonly name = 'fake:terrain';
  seen: string[] = [];
  async describe(request: { user: string }): Promise<string> {
    this.seen.push(request.user);
    return JSON.stringify({
      terrain: [
        { index: 0, key: 'green', label: '草地', confidence: 0.9 },
        { index: 1, key: 'ground', label: '黑土', confidence: 0.8 },
        { index: 2, key: 'road', label: '土路', confidence: 0.7 },
      ],
    });
  }
}

describe('pick terrain', () => {
  it('turns model picks into a pick table and drops unusable cells', async () => {
    const describer = new FakeDescriber();
    const result = await pickTerrain({
      sheets: [{ file: 'Tile_A2-1 (2).png', png: sheet() }],
      describer,
      terrains: ['green', 'ground', 'road'],
      kitId: 'village-cn',
      style: 'chinese-ancient',
    });

    // green 落在第 0 格；ground 指到第 1 格（黑块）应被刷掉；road 指到第 2 格（土）
    expect(result.picks.terrain?.green?.[0]).toMatchObject({ file: 'Tile_A2-1 (2).png', cell: [0, 0] });
    expect(result.rejected.ground?.[0].reason).toMatch(/dark|transparent/);
    expect(result.picks.terrain?.ground).toBeUndefined();

    // 提给模型的提示词里必须有风格约束——否则古镇会挑到现代柏油路
    expect(describer.seen[0]).toContain('chinese-ancient');
    expect(TERRAIN_SYSTEM_PROMPT).toContain('ground');
    expect(TERRAIN_SYSTEM_PROMPT).toContain('wall');
  });

  it('falls back to the next candidate when the best one is unusable', async () => {
    // 两个候选：0 号黑块（置信度高，但不可用）、2 号土（可用）
    const describer: ImageDescriber = {
      name: 'fake:fallback',
      async describe() {
        return JSON.stringify({
          terrain: [
            { index: 1, key: 'ground', label: '黑土', confidence: 0.95 },
            { index: 2, key: 'ground', label: '泥土', confidence: 0.6 },
          ],
        });
      },
    };
    const result = await pickTerrain({
      sheets: [{ file: 'Tile_A2-1 (2).png', png: sheet() }],
      describer,
      terrains: ['ground'],
      kitId: 'village-cn',
    });
    expect(result.picks.terrain?.ground?.[0].cell).toEqual([1, 0]);
    expect(result.chosen.ground?.label).toBe('泥土');
  });

  it('keeps going when one sheet comes back unparsable', async () => {
    let call = 0;
    const describer: ImageDescriber = {
      name: 'fake:flaky',
      async describe() {
        call += 1;
        // 第一张图集只回一段废话，第二张正常
        if (call === 1) return 'sorry, I cannot help with that';
        return JSON.stringify({ terrain: [{ index: 0, key: 'green', label: '草地', confidence: 0.9 }] });
      },
    };
    const result = await pickTerrain({
      sheets: [
        { file: 'broken.png', png: sheet() },
        { file: 'Tile_A2-1 (2).png', png: sheet() },
      ],
      describer,
      terrains: ['green'],
      kitId: 'village-cn',
      concurrency: 1,
    });
    // 解析失败的那张跳过，但另一张的结论必须留下
    expect(result.picks.terrain?.green?.[0].file).toBe('Tile_A2-1 (2).png');
  });
});
