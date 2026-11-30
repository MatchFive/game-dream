import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { describeTiles } from '../src/art/describe-tiles.js';
import type { ImageDescriber } from '../src/art/describe.js';

function tile(size: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < size * size; i += 1) {
    png.data[i * 4] = rgb[0];
    png.data[i * 4 + 1] = rgb[1];
    png.data[i * 4 + 2] = rgb[2];
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

/** 按"入参图片内容的 rgb 之和"回不同答案，便于验证每张图单独问过。 */
function scriptedDescriber(answer: (call: number) => string): ImageDescriber & { calls: number } {
  const describer = {
    name: 'scripted',
    calls: 0,
    async describe() {
      describer.calls += 1;
      return answer(describer.calls);
    },
  };
  return describer;
}

function setupKit(): string {
  const art = mkdtempSync(join(tmpdir(), 'gamedream describe '));
  const tiles = join(art, 'sect-arena', 'tiles');
  mkdirSync(tiles, { recursive: true });
  writeFileSync(join(tiles, 'ground.png'), tile(32, [160, 130, 90]));
  writeFileSync(join(tiles, 'plaza.png'), tile(32, [130, 130, 135]));
  return art;
}

describe('describe tiles', () => {
  it('labels each imported png and writes tiles.json next to them', async () => {
    const art = setupKit();
    const describer = scriptedDescriber((call) =>
      call === 1
        ? '{"label":"夯实黄土铺地","confidence":0.88}'
        : '```json\n{"label":"青灰长砖铺地","confidence":0.91}\n```',
    );
    const result = await describeTiles({ artDir: art, kitId: 'sect-arena', describer });

    expect(result.failed).toEqual([]);
    expect(result.tiles.ground?.label).toBe('夯实黄土铺地');
    // 模型常包 ```json，解析要能吃下来
    expect(result.tiles.plaza?.label).toBe('青灰长砖铺地');
    expect(describer.calls).toBe(2);

    const file = join(art, 'sect-arena', 'tiles.json');
    expect(existsSync(file)).toBe(true);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.tiles.ground.label).toBe('夯实黄土铺地');
    expect(saved.kitId).toBe('sect-arena');
  });

  it('keeps the labels it did not touch when only one key is described', async () => {
    const art = setupKit();
    await describeTiles({
      artDir: art,
      kitId: 'sect-arena',
      describer: scriptedDescriber(() => '{"label":"第一次的答案","confidence":0.5}'),
    });
    // 只重描 plaza：ground 的标签必须留着，否则补一个丢一个
    const second = await describeTiles({
      artDir: art,
      kitId: 'sect-arena',
      describer: scriptedDescriber(() => '{"label":"第二次的答案","confidence":0.9}'),
      only: ['plaza'],
    });
    expect(second.tiles.ground?.label).toBe('第一次的答案');
    expect(second.tiles.plaza?.label).toBe('第二次的答案');
  });

  it('records a failure instead of inventing a label', async () => {
    const art = setupKit();
    const describer: ImageDescriber = {
      name: 'garbage',
      async describe() {
        return '这块看起来像是地面。';
      },
    };
    const result = await describeTiles({ artDir: art, kitId: 'sect-arena', describer });
    // 不是 JSON 就不写标签：宁可在 verify 里显示"未审计"，也不要瞎猜一个
    expect(result.tiles.ground).toBeUndefined();
    expect(result.failed).toContain('ground');
    expect(result.failed).toContain('plaza');
  });
});
