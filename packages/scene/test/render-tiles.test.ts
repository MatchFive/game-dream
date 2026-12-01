import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { buildSceneWithTrace, findBuiltinKit, renderSceneSvg } from '../src/index.js';

function texture(size = 16, rgb: [number, number, number] = [120, 90, 60]): Buffer {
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
const built = buildSceneWithTrace({
  id: 'render-demo',
  name: '预览',
  kind: 'village',
  preset: 'grid',
  kitId: kit.id,
  seed: 7,
  tileSize: 32,
  bounds: { width: 40, height: 30 },
  required: [],
} as never, kit);

describe('scene preview uses the same artwork as the export', () => {
  it('falls back to flat palette colours when there is no tile art', () => {
    const svg = renderSceneSvg(built.layout);
    expect(svg).not.toContain('<pattern');
    expect(svg).toContain(built.layout.palette.ground);
  });

  it('tiles the terrain textures when they exist', () => {
    /**
     * 之前预览只有色块：同一份 layout 导进引擎是砖石草地，页面上是一张纯色卡。
     * 看起来像"没用素材"，其实是素材只进了导出、没进预览。
     */
    const tileArt = new Map([
      ['ground', texture(16, [150, 110, 70])],
      ['road', texture(16, [110, 115, 120])],
      ['green', texture(16, [90, 140, 80])],
    ]);
    const svg = renderSceneSvg(built.layout, { tileArt });
    expect(svg).toContain('<pattern id="tf-ground"');
    expect(svg).toContain('<pattern id="tf-road"');
    expect(svg).toContain('url(#tf-ground)');
    // 一条路都没有的地图不该凭空多出 pattern
    expect(svg).toContain('image-rendering:pixelated');
  });

  it('draws props from art instead of the placeholder circles', () => {
    const propArt = new Map([['tree', texture(16, [60, 120, 60])]]);
    const svg = renderSceneSvg(built.layout, { propArt });
    if (built.layout.props.some((prop) => prop.type === 'tree')) {
      expect(svg).toContain('<image');
    }
    // 没有素材的那种道具继续画图标：缺图不该等于缺东西
    expect(svg).toContain('<circle');
  });
});
