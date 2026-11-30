import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { inspectTile } from '../src/export/tiles.js';
import { importTiles, bestWindow, bestWindows, mergePicks, resample } from '../src/export/tiles-import.js';
import { villageCnKit, villageEuroKit, findBuiltinKit } from '../src/kits.js';
import { loadTileSource } from '../src/export/tile-art.js';
import { renderTileAtlas } from '../src/export/tiles.js';
import { parseSceneSpec, buildScene } from '../src/index.js';

/** 造一张 96×96 的单元：上半纯色 A、下半纯色 B（和 A2 图块的结构一样）。 */
function twoTone(): PNG {
  const png = new PNG({ width: 96, height: 96 });
  for (let y = 0; y < 96; y += 1) {
    for (let x = 0; x < 96; x += 1) {
      const o = (y * 96 + x) * 4;
      const top = y < 48;
      png.data[o] = top ? 240 : 40;
      png.data[o + 1] = top ? 240 : 90;
      png.data[o + 2] = top ? 240 : 40;
      png.data[o + 3] = 255;
    }
  }
  return png;
}

function writeSheet(dir: string, name: string, png: PNG): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), PNG.sync.write(png));
}

describe('tile import', () => {
  it('honours the at-hint instead of grabbing the flattest half', () => {
    const png = twoTone();
    const box = { x: 0, y: 0, w: 96, h: 96 };
    // 不给提示：上下两块都很平，谁赢取决于接缝打分，不能假设
    const bottom = bestWindow(png, box, 32, { at: [24, 72], radius: 14 });
    const top = bestWindow(png, box, 32, { at: [24, 20], radius: 14 });
    // 给了提示就必须落在指定半边——A2 单元上半是 autotile 四角、下半才是本体纹理
    expect(bottom.y).toBeGreaterThanOrEqual(48);
    expect(top.y).toBeLessThan(48);
  });

  it('downsamples without inventing colours', () => {
    const png = twoTone();
    const tile = resample(png, { x: 0, y: 48, w: 96, h: 96 - 48 }, 32);
    expect(tile.width).toBe(32);
    expect(tile.height).toBe(32);
    // 下半是纯色，缩完必须还是那个颜色（平均采样不该糊出新颜色）
    expect(tile.data[0]).toBe(40);
    expect(tile.data[1]).toBe(90);
    expect(tile.data[2]).toBe(40);
  });

  it('writes the layout the exporter reads, and clears stale variants', () => {
    const root = mkdtempSync(join(tmpdir(), 'gamedream tiles import '));
    const library = join(root, 'library');
    writeSheet(library, 'sheet.png', twoTone());
    const artDir = join(root, 'art');

    const result = importTiles({
      source: library,
      artDir,
      picks: {
        cellSize: 96,
        kitId: 'village-cn',
        terrain: { ground: [{ file: 'sheet.png', cell: [0, 0], at: [24, 72], radius: 14 }] },
        props: { tree: { file: 'sheet.png', rect: [0, 48, 40, 40] } },
      },
    });
    expect(result.terrains).toEqual(['ground']);
    expect(result.props).toEqual(['tree']);

    // 导出器按同名约定读回来
    const source = loadTileSource(artDir, 'village-cn');
    expect(source.terrain?.ground).toHaveLength(1);
    expect(source.props?.tree?.width).toBe(40);

    // 换一张表重跑：上一版的变体不能留着当"额外瓦片"
    writeFileSync(join(artDir, 'village-cn', 'tiles', 'ground-9.png'), PNG.sync.write(twoTone()));
    importTiles({
      source: library,
      artDir,
      picks: { cellSize: 96, kitId: 'village-cn', terrain: { ground: [{ file: 'sheet.png', cell: [0, 0], at: [24, 72], radius: 14 }] } },
    });
    const after = loadTileSource(artDir, 'village-cn');
    expect(after.terrain?.ground).toHaveLength(1);
  });

  it('uses imported tiles in the atlas instead of generated colour blocks', () => {
    const root = mkdtempSync(join(tmpdir(), 'gamedream tiles atlas '));
    const library = join(root, 'library');
    writeSheet(library, 'sheet.png', twoTone());
    const artDir = join(root, 'art');
    importTiles({
      source: library,
      artDir,
      picks: {
        cellSize: 96,
        kitId: 'village-cn',
        terrain: { ground: [{ file: 'sheet.png', cell: [0, 0], at: [24, 72], radius: 14 }] },
      },
    });

    const spec = parseSceneSpec({
      id: 'tiles', name: 'tiles', kind: 'village', kitId: 'village-cn', seed: 3,
      tileSize: 32, bounds: { width: 48, height: 44 }, required: ['tavern'], water: 'none',
    });
    const { layout } = buildScene(spec, villageCnKit);
    const source = loadTileSource(artDir, 'village-cn');
    const atlas = renderTileAtlas(layout, source);

    // 只导入一张素材也要出多个变体：那张图会被镜像补齐，
    // 否则整张地面就是同一块砖在重复（见 renderTileAtlas 里 variants 的说明）
    expect(atlas.variants.ground).toBeGreaterThan(1);
    // 但第一格必须还是素材本身，不能被镜像顶掉
    expect(atlas.total).toBeGreaterThan(1);
    // 第一格就是素材里的深棕色（40,90,40），不是 palette 的土黄
    const decoded = PNG.sync.read(atlas.png);
    expect([decoded.data[0], decoded.data[1], decoded.data[2]]).toEqual([40, 90, 40]);
  });
});

describe('builtin kits', () => {
  it('ships a chinese kit that reuses the euro geometry', () => {
    expect(findBuiltinKit('village-cn')).toBe(villageCnKit);
    expect(villageCnKit.prefabs.map((prefab) => prefab.id)).toEqual(villageEuroKit.prefabs.map((prefab) => prefab.id));
    expect(villageCnKit.style).toBe('chinese-ancient');
    // 换的是画风与配色，不是建筑角色——酒馆还是酒馆
    expect(villageCnKit.palette.ground).not.toBe(villageEuroKit.palette.ground);
  });
});

describe('partial tile import', () => {
  it('keeps the other terrains when only one key is re-imported', () => {
    // 真实踩到的：重挑 plaza 之后城墙突然消失——importTiles 一上来把 tiles/ 整个清空，
    // 而 `--key plaza` 只写回 plaza.png。表现是"换了个地板，墙没了"，且没有任何报错。
    const source = mkdtempSync(join(tmpdir(), 'gamedream partial src '));
    const art = mkdtempSync(join(tmpdir(), 'gamedream partial art '));
    // cell 是 [行, 列]：两个地形并排各占一格，所以图集要两格宽（192）
    const sheet = new PNG({ width: 192, height: 96 });
    sheet.data.fill(150);
    writeFileSync(join(source, 'sheet.png'), PNG.sync.write(sheet));

    const both = {
      cellSize: 96,
      kitId: 'sect-arena',
      terrain: {
        ground: [{ file: 'sheet.png', cell: [0, 0] as [number, number] }],
        wall: [{ file: 'sheet.png', cell: [0, 1] as [number, number] }],
      },
    };
    importTiles({ source, artDir: art, picks: both, tileSize: 48 });
    const wallFile = join(art, 'sect-arena', 'tiles', 'wall.png');
    expect(existsSync(wallFile)).toBe(true);

    // 只重导 ground：wall 必须还在
    importTiles({
      source,
      artDir: art,
      picks: { ...both, terrain: { ground: both.terrain.ground } },
      tileSize: 48,
    });
    expect(existsSync(wallFile)).toBe(true);
    expect(existsSync(join(art, 'sect-arena', 'tiles', 'ground.png'))).toBe(true);
  });
});

describe('picks merge', () => {
  it('keeps the keys it did not touch, and swaps wholesale for another kit', () => {
    const ground = { file: 'a.png', cell: [0, 0] as [number, number] };
    const plaza = { file: 'b.png', cell: [1, 1] as [number, number] };
    const base = { kitId: 'sect-arena', cellSize: 96, terrain: { ground: [ground] } };
    // 只重挑 plaza：ground 的记录不能丢，否则以后无法用 --picks 复现
    const merged = mergePicks(base, { kitId: 'sect-arena', cellSize: 96, terrain: { plaza: [plaza] } });
    expect(Object.keys(merged.terrain ?? {}).sort()).toEqual(['ground', 'plaza']);
    // 换套件就整份换：不同 kit 的选取不能混在一起
    const swapped = mergePicks(base, { kitId: 'village-cn', cellSize: 96, terrain: { plaza: [plaza] } });
    expect(Object.keys(swapped.terrain ?? {})).toEqual(['plaza']);
  });
});

describe('import guard', () => {
  it('refuses to write a tile cropped from a shadow', () => {
    // 现场：模型指着一块"大块石砖墙"，bestWindow 滑到阴影上，切出来亮度 4。
    // 导入阶段就该拦住——不写文件，导出时退回色块。
    const source = mkdtempSync(join(tmpdir(), 'gamedream import guard src '));
    const art = mkdtempSync(join(tmpdir(), 'gamedream import guard art '));
    const black = new PNG({ width: 96, height: 96 });
    black.data.fill(4);
    writeFileSync(join(source, 'black.png'), PNG.sync.write(black));

    const result = importTiles({
      source,
      artDir: art,
      picks: {
        cellSize: 96,
        kitId: 'sect-arena',
        terrain: { wall: [{ file: 'black.png', cell: [0, 0] }] },
      },
      tileSize: 48,
    });
    expect(result.files).toHaveLength(0);
    expect(result.skipped.map((item) => item.terrain)).toContain('wall');
    expect(existsSync(join(art, 'sect-arena', 'tiles', 'wall.png'))).toBe(false);
  });
});

describe('window picking', () => {
  it('walks past a seamless-but-unusable window instead of giving up', () => {
    // 现场：wall 连续三次裁出亮度 4。bestWindow 挑"接缝最不明显"，
    // 而阴影区的接缝恰恰最不明显——于是每次都选到同一块黑。
    // 现在按接缝排序多取几个，逐个过 inspectTile。
    const size = 96;
    const png = new PNG({ width: size, height: size });
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const o = (y * size + x) * 4;
        // 左半块纯黑（接缝极平滑），右半块亮砖（有纹理）
        const dark = x < size / 2;
        const v = dark ? 4 : 150 + ((x * 7 + y * 13) % 40);
        png.data[o] = v;
        png.data[o + 1] = v;
        png.data[o + 2] = v;
        png.data[o + 3] = 255;
      }
    }
    const cell = { x: 0, y: 0, w: size, h: size };
    const windows = bestWindows(png, cell, 48, undefined, 8);
    expect(windows.length).toBeGreaterThan(1);
    // 第一个多半落在黑区（接缝最顺）；能从候选里找到亮的，才算"不放弃"
    const usable = windows.find((box) => inspectTile(resample(png, box, 48)).ok);
    expect(usable).toBeTruthy();
  });
});
