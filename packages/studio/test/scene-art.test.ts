import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { findBuiltinKit } from '@gamedream/scene';
import { generateArtwork, kitArtDir, planKitArtwork, targetForPlanItem } from '../src/scene-art.js';

function tilePng(size = 64): Buffer {
  const png = new PNG({ width: size, height: size });
  png.data.fill(0);
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 120;
    png.data[i + 1] = 90;
    png.data[i + 2] = 60;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

interface Fixture {
  root: string;
  library: string;
}

/**
 * 一个"素材库里已经标好 prefab / 有道具和地砖"的工程。
 *
 * 素材库只放一张图集，索引里写清楚：哪块是 tavern、哪块是木箱、哪块是铺地。
 * 这正是"素材库里有对得上的图"的状态——之前这种状态也永远用不上。
 */
function makeProject(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'gamedream scene art '));
  const library = join(root, 'artlib');
  mkdirSync(library, { recursive: true });
  writeFileSync(join(library, 'sheet.png'), tilePng(160));

  const sprite = (index: number, extra: Record<string, unknown>) => ({
    id: `sheet.png#${index}`,
    sheet: 'sheet.png',
    index,
    x: 0,
    y: index * 20,
    w: 64,
    h: 64,
    area: 64 * 64,
    tileable: false,
    prefab: null,
    kind: 'prop',
    tags: [],
    label: '',
    ...extra,
  });

  writeFileSync(
    join(library, '.gamedream-index.json'),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      model: 'fake:labels',
      source: library,
      sheets: [{
        file: 'sheet.png',
        width: 160,
        height: 160,
        sprites: [
          sprite(0, { kind: 'building', label: '临街茶肆', prefab: 'tavern' }),
          sprite(1, { kind: 'building', label: '露天茶摊', prefab: 'tavern' }),
          sprite(2, { kind: 'prop', label: '木箱' }),
          sprite(3, { kind: 'prop', label: '四扇雕花折屏' }),
          sprite(4, { kind: 'terrain', label: '青砖铺地', tileable: true }),
        ],
      }],
    }, null, 2),
    'utf8',
  );
  return { root, library };
}

describe('planning kit artwork', () => {
  it('imports the prefab the index says is that prefab', () => {
    /**
     * 素材库里写着"这块是 tavern"，就没有理由再画一个灰方块。
     * 演武场那 5 张场景之前全用占位色块，就是因为这一步不存在。
     */
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    const plan = planKitArtwork(root, kit, { libraryDir: library, importMissing: true });
    const tavern = plan.items.find((item) => item.kind === 'prefab' && item.id === 'tavern');
    expect(tavern?.status).toBe('ready');
    expect(tavern?.source).toContain('临街茶肆');
    expect(existsSync(join(kitArtDir(root, kit.id), 'tavern.png'))).toBe(true);
    // 露天茶摊不能顶替 tavern：它没有室内，塞进地块就是错位
    expect(tavern?.source).not.toContain('露天');
  });

  it('reports the prefabs the index has nothing for, instead of drawing placeholders', () => {
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    const plan = planKitArtwork(root, kit, { libraryDir: library, importMissing: true });
    const smithy = plan.items.find((item) => item.kind === 'prefab' && item.id === 'smithy');
    expect(smithy?.status).toBe('missing');
    expect(smithy?.prompt).toBeTruthy();
    expect(plan.missing).toBeGreaterThan(0);
    // 缺口就是缺口：不写一张"看起来有图"的占位文件把它盖掉
    expect(existsSync(join(kitArtDir(root, kit.id), 'smithy.png'))).toBe(false);
  });

  it('picks single props and rejects combos', () => {
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    const plan = planKitArtwork(root, kit, { libraryDir: library, importMissing: true });
    const crate = plan.items.find((item) => item.kind === 'prop' && item.id === 'crate');
    expect(crate?.status).toBe('ready');
    expect(crate?.source).toContain('木箱');
    // 「四扇雕花折屏」里有个"花"字，但它不是花：错的道具比没有道具更糟
    const flower = plan.items.find((item) => item.kind === 'prop' && item.id === 'flower');
    expect(flower?.status).toBe('missing');
  });

  it('fills terrain tiles from tileable sprites', () => {
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    const plan = planKitArtwork(root, kit, { libraryDir: library, importMissing: true });
    const road = plan.items.find((item) => item.kind === 'tile' && item.id === 'road');
    expect(road?.status).toBe('ready');
    expect(existsSync(join(kitArtDir(root, kit.id), 'tiles', 'road.png'))).toBe(true);
  });

  it('does not touch the disk when only planning', () => {
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    planKitArtwork(root, kit, { libraryDir: library });
    expect(existsSync(join(kitArtDir(root, kit.id), 'tavern.png'))).toBe(false);
  });
});

describe('generating missing artwork', () => {
  it('writes generated files to the places the exporters read', async () => {
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    const plan = planKitArtwork(root, kit, { libraryDir: library, importMissing: true });
    const missing = plan.items.filter((item) => item.status === 'missing');
    expect(missing.length).toBeGreaterThan(0);

    const produced = join(root, 'generated.png');
    writeFileSync(produced, tilePng(32));
    let calls = 0;
    const state = await generateArtwork(
      plan,
      async () => {
        calls += 1;
        return produced;
      },
      () => {},
    );
    expect(calls).toBe(missing.length);
    expect(state.status).toBe('done');
    expect(state.done).toBe(missing.length);
    expect(state.log.every((entry) => entry.ok)).toBe(true);

    // prefab 落在 <kit>/<id>.png，道具落在 props/，地形落在 tiles/
    expect(readFileSync(targetForPlanItem(plan, missing[0]!)).length).toBeGreaterThan(0);
    const kinds = new Set(missing.map((item) => item.kind));
    expect(kinds.has('prefab')).toBe(true);
  });

  it('keeps going when one item fails, and says which one', async () => {
    const { root, library } = makeProject();
    const kit = findBuiltinKit('village-cn')!;
    const plan = planKitArtwork(root, kit, { libraryDir: library, importMissing: true });
    let calls = 0;
    const state = await generateArtwork(
      plan,
      async () => {
        calls += 1;
        if (calls === 1) throw new Error('ComfyUI 挂了');
        return null;
      },
      () => {},
    );
    // 一张失败不该让整批停：素材缺口是一组，逐个补
    expect(state.status).toBe('done');
    expect(state.log[0]?.ok).toBe(false);
    expect(state.log[0]?.detail).toContain('ComfyUI');
  });
});
