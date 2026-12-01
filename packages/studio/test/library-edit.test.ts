import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { startStudioServer, type StudioServerHandle } from '../src/index.js';
import {
  deleteLibraryAsset,
  deleteLibrarySprite,
  libraryThumbnail,
  setSpritePrefab,
} from '../src/library.js';

/** 一张 120×120 的图集：左上 60×60 的"建筑"，右下 40×40 的"铺地"。 */
function sheetPng(): Buffer {
  const png = new PNG({ width: 120, height: 120 });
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
  paint(10, 10, 60, 60, [180, 90, 60]);
  paint(70, 70, 40, 40, [90, 110, 140]);
  return PNG.sync.write(png);
}

interface Fixture {
  root: string;
  library: string;
  indexFile: string;
}

/**
 * 一个"配了素材库"的工程：共享索引在素材库里，生成入库的图在 `ingested/` 下。
 *
 * 关键点：**共享索引**。页面读的是它，写入也必须写它——之前两边各写一份，
 * 改完刷新就"没生效"。
 */
function makeProject(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'gamedream library edit '));
  const library = join(root, 'artlib');
  mkdirSync(join(library, 'ingested'), { recursive: true });
  writeFileSync(join(library, 'sheet.png'), sheetPng());
  writeFileSync(join(library, 'ingested', 'gen-1.png'), sheetPng());

  const indexFile = join(library, '.gamedream-index.json');
  writeFileSync(
    indexFile,
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      model: 'fake:labels',
      source: library,
      sheets: [
        {
          file: 'sheet.png',
          width: 120,
          height: 120,
          sprites: [
            {
              id: 'sheet.png#0', sheet: 'sheet.png', index: 0,
              x: 10, y: 10, w: 60, h: 60, area: 3600,
              kind: 'building', label: '临街茶肆', tags: ['tavern'], prefab: 'tavern', tileable: false,
            },
            {
              id: 'sheet.png#1', sheet: 'sheet.png', index: 1,
              x: 70, y: 70, w: 40, h: 40, area: 1600,
              kind: 'terrain', label: '青砖铺地', tags: ['brick'], prefab: null, tileable: true,
            },
          ],
        },
        {
          file: 'ingested/gen-1.png',
          width: 120,
          height: 120,
          sprites: [
            {
              id: 'ingested/gen-1.png#0', sheet: 'ingested/gen-1.png', index: 0,
              x: 10, y: 10, w: 60, h: 60, area: 3600,
              kind: 'prop', label: '白色卷毛小狗', tags: ['dog'], prefab: null, tileable: false,
            },
          ],
        },
      ],
    }, null, 2),
    'utf8',
  );

  // 设置里配好素材库：这样 resolveLibraryIndex 才会选共享索引
  mkdirSync(join(root, '.gamedream', 'studio'), { recursive: true });
  writeFileSync(
    join(root, '.gamedream', 'studio', 'settings.json'),
    JSON.stringify({ art: { library } }, null, 2),
    'utf8',
  );
  return { root, library, indexFile };
}

function readIndex(file: string): { sheets: Array<{ file: string; sprites: Array<Record<string, unknown>> }> } {
  return JSON.parse(readFileSync(file, 'utf8')) as ReturnType<typeof readIndex>;
}

const handles: StudioServerHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.close();
});

describe('library assets from sub-folders', () => {
  it('serves a thumbnail for a sheet inside ingested/', async () => {
    /**
     * 这条是回归：路由写的是 `([^/]+)`，而 pathname 已经被 decode 过一次——
     * `ingested%2Fgen-1.png` 变成 `ingested/gen-1.png` 就匹配不上，
     * 结果是**生成的素材一张都显示不出来**，但它们在索引里好好的。
     */
    const { root } = makeProject();
    const studio = await startStudioServer({ projectDir: root, workspaceDir: root, port: 0 });
    handles.push(studio);
    const response = await fetch(`${studio.url}/api/library/thumb/ingested%2Fgen-1.png/0.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(100);
  });

  it('crops a sub-folder sheet directly', () => {
    const { root, library } = makeProject();
    const png = libraryThumbnail(root, 'ingested/gen-1.png', 0, library);
    expect(png).not.toBeNull();
    // 裁的是 60×60 那块，不是整张 120×120
    expect((png as Buffer).readUInt32BE(16)).toBe(60);
  });

  it('saves a prefab label into the index it read (the shared one)', () => {
    const { root, library, indexFile } = makeProject();
    const result = setSpritePrefab(root, { sheet: 'sheet.png', index: 1, prefab: 'market-hall' }, library);
    expect(result.ok).toBe(true);
    // 写的是共享索引：写到项目里那份等于没改，下次读的还是这份
    const saved = readIndex(indexFile).sheets[0]!.sprites[1] as { prefab?: string };
    expect(saved.prefab).toBe('market-hall');
  });
});

describe('deleting library assets', () => {
  it('removes a generated asset: file and every slice of it', () => {
    const { root, library } = makeProject();
    const result = deleteLibraryAsset(root, { sheet: 'ingested/gen-1.png' }, library);
    expect(result.ok).toBe(true);
    expect(result.sprites).toBe(1);
    expect(existsSync(join(library, 'ingested', 'gen-1.png'))).toBe(false);
    const index = readIndex(join(library, '.gamedream-index.json'));
    expect(index.sheets.some((sheet) => sheet.file === 'ingested/gen-1.png')).toBe(false);
    // 别的图集不能受牵连
    expect(index.sheets.some((sheet) => sheet.file === 'sheet.png')).toBe(true);
  });

  it('refuses to delete an original sheet file', () => {
    /**
     * 原始图集是几百块的来源：删一张图等于把索引里一大片变成 404。
     * 页面上的一个按钮不该有这种权力——只允许删我们自己写进 ingested/ 的。
     */
    const { root, library } = makeProject();
    const result = deleteLibraryAsset(root, { sheet: 'sheet.png' }, library);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('ingested');
    expect(existsSync(join(library, 'sheet.png'))).toBe(true);
  });

  it('drops one sprite from the index and keeps the sheet file', () => {
    const { root, library } = makeProject();
    const result = deleteLibrarySprite(root, { sheet: 'sheet.png', index: 0 }, library);
    expect(result.ok).toBe(true);
    expect(result.remaining).toBe(1);
    const index = readIndex(join(library, '.gamedream-index.json'));
    const sheet = index.sheets.find((item) => item.file === 'sheet.png');
    expect(sheet?.sprites).toHaveLength(1);
    // 文件还在：只是不当素材用了，重新索引还能找回来
    expect(existsSync(join(library, 'sheet.png'))).toBe(true);
  });

  it('drops the sheet entry when its last sprite goes away', () => {
    const { root, library } = makeProject();
    const result = deleteLibrarySprite(root, { sheet: 'ingested/gen-1.png', index: 0 }, library);
    expect(result.ok).toBe(true);
    const index = readIndex(join(library, '.gamedream-index.json'));
    expect(index.sheets.some((sheet) => sheet.file === 'ingested/gen-1.png')).toBe(false);
  });
});
