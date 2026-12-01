import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { buildSceneWithTrace, findBuiltinKit, loadTileSource, renderSceneSvg } from '../src/index.js';

function tile(rgb: [number, number, number], size = 16): Buffer {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgb[0];
    png.data[i + 1] = rgb[1];
    png.data[i + 2] = rgb[2];
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

const kit = findBuiltinKit('village-cn')!;

function build(terrain: Record<string, string>) {
  return buildSceneWithTrace({
    id: 'terrain-demo',
    name: '换皮',
    kind: 'village',
    preset: 'grid',
    kitId: kit.id,
    seed: 3,
    tileSize: 32,
    bounds: { width: 40, height: 30 },
    required: [],
    terrain,
  } as never, kit);
}

describe('per-scene terrain overrides', () => {
  it('carries the override from spec into the layout', () => {
    /**
     * 同一套 kit 的所有场景共用一套瓦片，于是五张"不同"的图进去看是同一块地。
     * spec.terrain 让每张图能换地表材质，而不用为每张图造一套 kit。
     */
    const { layout } = build({ ground: 'sand' });
    expect(layout.terrain).toEqual({ ground: 'sand' });
  });

  it('loads the replacement tile into the exported tile source', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamedream terrain '));
    const kitDir = join(dir, kit.id);
    mkdirSync(join(kitDir, 'tiles'), { recursive: true });
    writeFileSync(join(kitDir, 'tiles', 'ground.png'), tile([120, 90, 60]));
    writeFileSync(join(kitDir, 'tiles', 'sand.png'), tile([220, 200, 140]));

    const plain = loadTileSource(dir, kit.id);
    const swapped = loadTileSource(dir, kit.id, { ground: 'sand' });
    const colorOf = (source: typeof plain): number[] => {
      const image = source.terrain?.ground?.[0];
      return image ? [image.data[0]!, image.data[1]!, image.data[2]!] : [];
    };
    expect(colorOf(plain)).toEqual([120, 90, 60]);
    expect(colorOf(swapped)).toEqual([220, 200, 140]);
    // 没被替换的地形仍然按原来的名字找，不该被清空
    expect(swapped.terrain?.ground).toHaveLength(1);
  });

  it('preview asks for the swapped tile, not the original one', () => {
    const { layout } = build({ ground: 'sand', road: 'rock' });
    const asked: string[] = [];
    const svg = renderSceneSvg(layout, {
      tileUrl: (terrain) => {
        asked.push(terrain);
        return `/tiles/${terrain}.png`;
      },
    });
    expect(asked).toContain('sand');
    expect(asked).toContain('rock');
    // 预览里铺的是换过的那张，而不是 ground.png
    expect(svg).toContain('/tiles/sand.png');
  });
});
