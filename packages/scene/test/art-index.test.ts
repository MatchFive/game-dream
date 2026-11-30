import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import {
  buildArtIndex,
  findSprites,
  indexStats,
  allowKindsForPrefab,
  mergeIndexes,
  selectSheets,
  pickSprites,
  pickPrefabArt,
  pickPropArt,
  readIndex,
  writePropArt,
  writeIndex,
  type ArtIndex,
} from '../src/art/index-db.js';
import { contactSheet, decodePngImage, encodePngImage, sliceSheet } from '../src/art/slice-sheet.js';
import { labelPrompt, type ImageDescriber } from '../src/art/describe.js';

/** 造一张 200×100 的"图集"：左边 60×60 的块、右边 60×40 的块，中间透明。 */
function twoSprites(): PNG {
  const png = new PNG({ width: 200, height: 100 });
  png.data.fill(0);
  const paint = (x0: number, y0: number, w: number, h: number, rgb: [number, number, number]) => {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) {
        const o = (y * png.width + x) * 4;
        png.data[o] = rgb[0];
        png.data[o + 1] = rgb[1];
        png.data[o + 2] = rgb[2];
        png.data[o + 3] = 255;
      }
    }
  };
  paint(10, 10, 60, 60, [200, 80, 60]);
  paint(120, 30, 60, 40, [60, 120, 200]);
  return png;
}

describe('slice sheet', () => {
  it('finds each sprite and numbers them in reading order', () => {
    const png = decodePngImage(PNG.sync.write(twoSprites()));
    const sprites = sliceSheet(png, { minSide: 12, minArea: 120 });
    expect(sprites).toHaveLength(2);
    expect(sprites[0]).toMatchObject({ x: 10, y: 10, w: 60, h: 60, index: 0 });
    expect(sprites[1]).toMatchObject({ x: 120, y: 30, w: 60, h: 40, index: 1 });
  });

  it('draws readable numbers into the contact sheet', () => {
    const png = decodePngImage(PNG.sync.write(twoSprites()));
    const sprites = sliceSheet(png);
    const sheet = contactSheet(png, sprites, { cols: 2, cell: 120 });
    expect(sheet.width).toBe(240);
    // 编号是深色像素：左上角必须出现比背景暗的像素，否则模型读不到号
    const dark = (x: number, y: number) => sheet.data[(y * sheet.width + x) * 4] < 120;
    let found = false;
    for (let y = 4; y < 20 && !found; y += 1) {
      for (let x = 4; x < 20 && !found; x += 1) found = dark(x, y);
    }
    expect(found).toBe(true);
  });
});

/** 假视觉模型：按编号返回固定分类，验的是流程而不是模型。 */
class FakeDescriber implements ImageDescriber {
  readonly name = 'fake:labels';
  calls: number[][] = [];
  async describe(request: { user: string }): Promise<string> {
    const indices = [...request.user.matchAll(/(\d+)/g)].map((match) => Number(match[1]));
    this.calls.push(indices);
    return JSON.stringify({
      sprites: indices.map((index) => ({
        index,
        kind: index === 1 ? 'prop' : 'building',
        label: index === 1 ? '货摊' : '临街茶肆',
        tags: index === 1 ? ['stall'] : ['tea', 'shop'],
        prefab: index === 1 ? null : 'tavern',
        tileable: false,
      })),
    });
  }
}

describe('art index', () => {
  it('labels every sprite, batches the calls and stays queryable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gamedream art index '));
    const library = join(root, 'library');
    mkdirSync(library, { recursive: true });
    writeFileSync(join(library, 'sheet.png'), PNG.sync.write(twoSprites()));
    const describer = new FakeDescriber();

    const index = await buildArtIndex({ source: library, describer, batch: 8 });
    expect(index.sheets).toHaveLength(1);
    expect(index.sheets[0].sprites).toHaveLength(2);
    expect(index.model).toBe('fake:labels');

    const stats = indexStats(index);
    expect(stats.sprites).toBe(2);
    expect(stats.labelled).toBe(2);
    expect(stats.byKind).toMatchObject({ building: 1, prop: 1 });

    // 按语义查：设计器说"要茶肆"，拿到的就是那一块
    expect(findSprites(index, { text: '茶肆' }).map((sprite) => sprite.id)).toEqual(['sheet.png#0']);
    expect(findSprites(index, { kind: 'prop' })).toHaveLength(1);
    expect(findSprites(index, { prefab: 'tavern' })).toHaveLength(1);
  });

  it('round-trips through a file so other tools can read it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gamedream art index file '));
    const library = join(root, 'library');
    mkdirSync(library, { recursive: true });
    writeFileSync(join(library, 'sheet.png'), PNG.sync.write(twoSprites()));
    const index = await buildArtIndex({ source: library, describer: new FakeDescriber() });
    const file = writeIndex(join(root, 'index.json'), index);
    expect(readFileSync(file, 'utf8')).toContain('"kind": "building"');
    expect(readIndex(file).sheets[0].sprites[0].label).toBe('临街茶肆');
  });

  it('prefers a shape that fits the prefab instead of the biggest sprite', async () => {
    const wide = {
      id: 'a#1', sheet: 'a', index: 1, x: 0, y: 0, w: 160, h: 60, area: 9600,
      kind: 'building' as const, label: '长排铺面', tags: [], prefab: 'house-long', tileable: false,
    };
    const square = {
      id: 'a#2', sheet: 'a', index: 2, x: 0, y: 0, w: 120, h: 120, area: 14400,
      kind: 'building' as const, label: '方正小楼', tags: [], prefab: 'house-long', tileable: false,
    };
    const index: ArtIndex = {
      version: 1,
      createdAt: new Date().toISOString(),
      model: 'fake',
      source: 'nowhere',
      sheets: [{ file: 'a', width: 200, height: 200, sprites: [wide, square] }],
    };
    // house-long 期望宽高比 ~1.7；面积上方形更大，但形态差太多，不该被选中
    const picks = pickPrefabArt(index, [{ id: 'house-long', aspect: 1.73 }]);
    expect(picks).toHaveLength(1);
    expect(picks[0].sprite.id).toBe('a#1');
    expect(picks[0].alternatives.map((sprite) => sprite.id)).toEqual(['a#2']);
  });

  it('leaves a prefab empty instead of borrowing a wrong building', async () => {
    const only = {
      id: 'a#1', sheet: 'a', index: 1, x: 0, y: 0, w: 96, h: 96, area: 9216,
      kind: 'building' as const, label: '小楼', tags: [], prefab: 'house-small', tileable: false,
    };
    const index: ArtIndex = {
      version: 1,
      createdAt: new Date().toISOString(),
      model: 'fake',
      source: 'nowhere',
      sheets: [{ file: 'a', width: 96, height: 96, sprites: [only] }],
    };
    const picks = pickPrefabArt(index, [{ id: 'house-small', aspect: 1.1 }, { id: 'chapel', aspect: 0.95 }]);
    // 缺美术比配错美术好发现：chapel 没有候选就必须空着
    expect(picks.map((pick) => pick.prefab)).toEqual(['house-small']);
  });

  it('encodes and decodes the same picture', () => {
    const png = twoSprites();
    const round = decodePngImage(encodePngImage(decodePngImage(PNG.sync.write(png))));
    expect(round.width).toBe(200);
    expect(round.data.length).toBe(200 * 100 * 4);
  });
});

describe('prop art', () => {
  const index: ArtIndex = {
    version: 1,
    createdAt: '2026-11-30T00:00:00.000Z',
    model: 'test',
    source: 'lib',
    sheets: [{
      file: 'sheet.png',
      width: 768,
      height: 768,
      sprites: [
        { id: 'sheet.png#1', sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 8100, index: 1, kind: 'prop', label: '石灯笼', tags: ['lantern', '灯'], prefab: null, tileable: false },
        { id: 'sheet.png#2', sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 9000, index: 2, kind: 'prop', label: '木箱堆', tags: ['crate'], prefab: null, tileable: false },
        { id: 'sheet.png#3', sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 8000, index: 3, kind: 'decoration', label: '门派旗杆', tags: ['flag'], prefab: null, tileable: false },
        { id: 'sheet.png#4', sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 12000, index: 4, kind: 'building', label: '演武厅', tags: [], prefab: 'viewing-hall', tileable: false },
        { id: 'sheet.png#5', sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 7000, index: 5, kind: 'prop', label: '不知名物件', tags: [], prefab: null, tileable: false },
      ],
    }],
  };

  it('maps labels to the seven prop kinds and skips what it cannot name', () => {
    const picks = pickPropArt(index);
    const byKind = new Map(picks.map((pick) => [pick.kind, pick.sprite.label]));
    expect(byKind.get('lamp')).toBe('石灯笼');
    expect(byKind.get('crate')).toBe('木箱堆');
    expect(byKind.get('sign')).toBe('门派旗杆');
    // 认不出来的不能硬凑：色块顶着比配错强
    expect(byKind.has('well')).toBe(false);
    expect(byKind.has('dock')).toBe(false);
    // 建筑即使面积最大也不能当道具（不然院子里会摆一栋楼）
    expect(picks.some((pick) => pick.sprite.label === '演武厅')).toBe(false);
  });

  it('writes one png per picked kind into props/', () => {
    const source = mkdtempSync(join(tmpdir(), 'gamedream prop art src '));
    const art = mkdtempSync(join(tmpdir(), 'gamedream prop art out '));
    const sheet = new PNG({ width: 96, height: 96 });
    sheet.data.fill(180);
    writeFileSync(join(source, 'sheet.png'), PNG.sync.write(sheet));
    const single: ArtIndex = {
      ...index,
      sheets: [{ ...index.sheets[0], width: 96, height: 96, sprites: [{ ...index.sheets[0].sprites[0], w: 96, h: 96 }] }],
    };
    const picks = pickPropArt(single);
    const files = writePropArt({ index: single, source, artDir: art, kitId: 'sect-arena', picks });
    expect(files).toHaveLength(1);
    expect(files[0].endsWith(join('sect-arena', 'props', 'lamp.png'))).toBe(true);
  });
});

describe('prefab art affinity', () => {
  it('prefers a building whose label matches the prefab name over a mislabelled one', () => {
    // 真实踩到的：模型把"青篷市集摊位"标成了 spar-platform（演武台），
    // 于是演武场正中间摆了个摊位。名字对不上的候选必须让位。
    const sprite = (id: string, label: string, prefab: string | null, tags: string[] = []) => ({
      id, sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 8100, index: Number(id.split('#')[1]),
      kind: 'building' as const, label, tags, prefab, tileable: false,
    });
    const index: ArtIndex = {
      version: 1,
      createdAt: '2026-11-30T00:00:00.000Z',
      model: 'test',
      source: 'lib',
      sheets: [{
        file: 'sheet.png',
        width: 768,
        height: 768,
        sprites: [
          sprite('sheet.png#1', '青篷市集摊位', 'spar-platform'),
          sprite('sheet.png#2', '武馆演武厅', null, ['演武']),
          sprite('sheet.png#3', '弟子居舍', 'disciple-hut'),
        ],
      }],
    };

    const picks = pickPrefabArt(index, [{ id: 'spar-platform', aspect: 1 }]);
    expect(picks).toHaveLength(1);
    expect(picks[0].sprite.label).toBe('武馆演武厅');
  });

  it('falls back to shape when no label matches', () => {
    const sprite = (id: string, label: string, w: number, h: number) => ({
      id, sheet: 'sheet.png', x: 0, y: 0, w, h, area: w * h, index: Number(id.split('#')[1]),
      kind: 'building' as const, label, tags: [], prefab: 'gate-tower', tileable: false,
    });
    const index: ArtIndex = {
      version: 1,
      createdAt: '2026-11-30T00:00:00.000Z',
      model: 'test',
      source: 'lib',
      sheets: [{
        file: 'sheet.png',
        width: 768,
        height: 768,
        sprites: [sprite('sheet.png#1', '长条', 120, 60), sprite('sheet.png#2', '方块', 90, 90)],
      }],
    };
    // 名字都认不出时按形态比：宽高比 2.0 的 prefab 挑 120×60，不挑 90×90
    const picks = pickPrefabArt(index, [{ id: 'gate-tower', aspect: 2 }]);
    expect(picks[0].sprite.label).toBe('长条');
  });
});

describe('prefab art is not cloned', () => {
  it('does not give two prefabs the same sprite when a fresh one exists', () => {
    // 一套镇子里每栋房子都是同一张立绘，等于没有美术。
    // 有没用过的候选就必须换一个——哪怕形态分稍微差一点。
    const sprite = (id: string, label: string, prefab: string | null, tags: string[] = []) => ({
      id, sheet: 'sheet.png', x: 0, y: 0, w: 90, h: 90, area: 8100, index: Number(id.split('#')[1]),
      kind: 'building' as const, label, tags, prefab, tileable: false,
    });
    const index: ArtIndex = {
      version: 1,
      createdAt: '2026-11-30T00:00:00.000Z',
      model: 'test',
      source: 'lib',
      sheets: [{
        file: 'sheet.png',
        width: 768,
        height: 768,
        sprites: [
          sprite('sheet.png#1', '小屋', 'house-small', ['house']),
          sprite('sheet.png#2', '房舍', null, ['house']),
        ],
      }],
    };
    const picks = pickPrefabArt(index, [
      { id: 'house-small', aspect: 1 },
      { id: 'house-long', aspect: 1.4 },
    ]);
    expect(picks).toHaveLength(2);
    expect(picks[0].sprite.id).not.toBe(picks[1].sprite.id);
  });
});

describe('prefab art eligibility', () => {
  const sprite = (id: string, kind: string, label: string, w: number, h: number, prefab: string | null, tags: string[] = []) => ({
    id, sheet: 'sheet.png', x: 0, y: 0, w, h, area: w * h, index: Number(id.split('#')[1]),
    kind: kind as 'building', label, tags, prefab, tileable: false,
  });

  it('gives a house-sized workshop only building art, never a prop', () => {
    // 现场：铁匠铺是 6×6 的房子，role=workshop；只按 role 放开 prop，
    // 它拿到了 tags 带"染坊"的素帛晾晒架（一个挂白布的架子）。
    expect(allowKindsForPrefab({ role: 'workshop', footprint: { minWidth: 6, minHeight: 6 } })).toEqual(['building']);
    // 3×3 的兵器架才是道具位
    expect(allowKindsForPrefab({ role: 'workshop', footprint: { minWidth: 3, minHeight: 3 } })).toContain('prop');
    // 山门=牌坊，素材库单独归了 gate
    expect(allowKindsForPrefab({ role: 'landmark', footprint: { minWidth: 6, minHeight: 4 } })).toContain('gate');
  });

  it('falls back to buildings when the only candidate is a mislabelled prop', () => {
    // 模型把"素帛晾晒架"标成了 smithy。候选非空但名字一个都对不上，
    // 应当整批作废、换成建筑兜底，而不是把架子当房子用。
    const index: ArtIndex = {
      version: 1,
      createdAt: '2026-11-30T00:00:00.000Z',
      model: 'test',
      source: 'lib',
      sheets: [{
        file: 'sheet.png',
        width: 768,
        height: 768,
        sprites: [
          sprite('sheet.png#1', 'prop', '素帛晾晒架', 90, 91, 'smithy', ['染坊', '丝织']),
          sprite('sheet.png#2', 'building', '丹药阁', 92, 88, null),
        ],
      }],
    };
    const picks = pickPrefabArt(index, [{ id: 'smithy', aspect: 1, allowKinds: ['building'] }]);
    expect(picks).toHaveLength(1);
    expect(picks[0].sprite.label).toBe('丹药阁');
    expect(picks[0].shapeFallback).toBe(true);
  });
});

describe('resumable index', () => {
  it('skips sheets that are already in the index and never calls the model for them', async () => {
    // 现场：216 张要跑两小时，中途断了要重来——所以只跑了 4 张。
    // 断点续跑的核心就是"已经索引过的一张都不再问模型"。
    const source = mkdtempSync(join(tmpdir(), 'gamedream resume src '));
    const png = new PNG({ width: 96, height: 96 });
    png.data.fill(120);
    writeFileSync(join(source, 'a.png'), PNG.sync.write(png));
    writeFileSync(join(source, 'b.png'), PNG.sync.write(png));

    const describer: ImageDescriber = {
      name: 'must-not-be-called',
      async describe() {
        throw new Error('model was called for an already-indexed sheet');
      },
    };
    const result = await buildArtIndex({ source, describer, skip: ['a.png', 'b.png'] });
    expect(result.sheets).toEqual([]);
  });

  it('merges new sheets after the old ones and lets a re-index replace its own sheet', () => {
    const sheet = (file: string, label: string) => ({
      file,
      width: 96,
      height: 96,
      model: 'm',
      sprites: [{
        id: `${file}#1`, sheet: file, x: 0, y: 0, w: 96, h: 96, area: 9216, index: 1,
        kind: 'building' as const, label, tags: [], prefab: null, tileable: false,
      }],
    });
    const previous = { version: 1 as const, createdAt: 't0', model: 'm', source: 'lib', sheets: [sheet('a.png', '旧A'), sheet('b.png', 'B')] };
    const next = { version: 1 as const, createdAt: 't1', model: 'm', source: 'lib', sheets: [sheet('a.png', '新A'), sheet('c.png', 'C')] };

    const merged = mergeIndexes(previous, next);
    expect(merged.sheets.map((item) => item.file)).toEqual(['a.png', 'b.png', 'c.png']);
    // 同名图集以新一轮为准，不能留着旧标签
    expect(merged.sheets[0].sprites[0].label).toBe('新A');
  });
});

describe('sheet selection', () => {
  const files = ['Ancient_Chinese_Inn_01.png', 'Ancient_Chinese_Market_01.png', 'Ocean_01.png', 'wuxia-2_01.png'];

  it('filters by topic before applying the limit', () => {
    // 顺序错了就会出现"取了 8 张再过滤，结果一张不剩"
    expect(selectSheets(files, { match: 'wuxia', limit: 8 })).toEqual(['wuxia-2_01.png']);
    expect(selectSheets(files, { match: 'Ancient_Chinese', limit: 1 })).toEqual(['Ancient_Chinese_Inn_01.png']);
  });

  it('drops already-indexed sheets first, then filters, then limits', () => {
    const picked = selectSheets(files, {
      skip: ['Ancient_Chinese_Inn_01.png'],
      match: 'ancient_chinese',
      limit: 5,
    });
    expect(picked).toEqual(['Ancient_Chinese_Market_01.png']);
  });

  it('takes everything when nothing is specified', () => {
    expect(selectSheets(files, {})).toEqual(files);
  });
});

describe('shape fallback refuses open-air structures', () => {
  it('never hands a stall to a house-sized prefab', () => {
    // 现场：索引从 5 张涨到 13 张之后，smithy 从"丹药阁"变成了"红篷瓷碗摊"——
    // 摊位有顶没墙，模型归成 building，形态又和房子接近，兜底正好挑中它。
    // 跑量反而让它变差：候选越多，兜底越容易撞上这类"看着像房子"的东西。
    const sprite = (id: string, label: string, w: number, h: number, tags: string[] = []) => ({
      id, sheet: 'sheet.png', x: 0, y: 0, w, h, area: w * h, index: Number(id.split('#')[1]),
      kind: 'building' as const, label, tags, prefab: null, tileable: false,
    });
    const index: ArtIndex = {
      version: 1,
      createdAt: '2026-11-30T00:00:00.000Z',
      model: 'test',
      source: 'lib',
      sheets: [{
        file: 'sheet.png',
        width: 768,
        height: 768,
        sprites: [
          // 形态几乎完美（94×94），但它是摊子
          sprite('sheet.png#1', '红篷瓷碗摊', 94, 94, ['stall']),
          sprite('sheet.png#2', '丹药阁', 92, 88),
        ],
      }],
    };
    const picks = pickPrefabArt(index, [{ id: 'smithy', aspect: 1, allowKinds: ['building'] }]);
    expect(picks).toHaveLength(1);
    expect(picks[0].sprite.label).toBe('丹药阁');
  });
});

describe('ingest-friendly indexing', () => {
  const paint = (size: number, dark: (x: number, y: number) => boolean) => {
    const png = new PNG({ width: size, height: size });
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const o = (y * size + x) * 4;
        const inside = dark(x, y);
        png.data[o] = 40;
        png.data[o + 1] = 40;
        png.data[o + 2] = 40;
        png.data[o + 3] = inside ? 255 : 0;
      }
    }
    return png;
  };

  it('falls back to the whole image when slicing only produces fragments', () => {
    // 单件贴纸：主体 + 一圈断开的高光，连通域会切成两半；最大块占绝大部分前景
    const png = paint(120, (x, y) => {
      const inBody = x > 20 && x < 100 && y > 20 && y < 100;
      const inHighlight = x > 101 && x < 105 && y > 20 && y < 100;
      return inBody || inHighlight;
    });
    const sprites = pickSprites(png, 'auto');
    expect(sprites).toHaveLength(1);
    // 退回整张时按透明边裁过：包围盒应该覆盖主体+高光
    expect(sprites[0].w).toBeGreaterThanOrEqual(79);
  });

  it('keeps separate objects separate', () => {
    // 两个等大的物件：不该被合并成一张
    const png = paint(120, (x, y) =>
      (x > 10 && x < 50 && y > 10 && y < 50) || (x > 65 && x < 105 && y > 65 && y < 105));
    expect(pickSprites(png, 'auto')).toHaveLength(2);
    expect(pickSprites(png, 'whole')).toHaveLength(1);
  });

  it('tells the model to trust pixels over the hint', () => {
    // 提示写"江南民居"，切出来可能只是个屋檐——直接把 prompt 当标签就全错了
    const prompt = labelPrompt({
      sheetName: 'ingested/abc.png',
      indices: [1],
      prefabs: [],
      hint: '这张图的来源：名称：青瓦民居',
    });
    expect(prompt).toContain('青瓦民居');
    expect(prompt).toContain('trust the pixels');
  });
});
