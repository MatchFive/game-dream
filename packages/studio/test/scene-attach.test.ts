import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sceneAttachPrompt, sceneIntegration } from '../src/scenes.js';

/**
 * 造一个"场景已经导出、但游戏还没接"的工程：
 * `game/scenes/<id>/` 里全是产物（README 自己都写着 res://game/scenes/...），
 * 代码在 `modules/` 下。
 */
function makeProject(withWiring: boolean): { root: string; id: string } {
  const root = mkdtempSync(join(tmpdir(), 'gamedream attach '));
  const id = 'arena-demo';
  const sceneDir = join(root, 'game', 'scenes', id);
  mkdirSync(sceneDir, { recursive: true });
  writeFileSync(join(sceneDir, 'README.md'), `入口：res://game/scenes/${id}/scene.tscn\n`);
  writeFileSync(join(sceneDir, 'scene.tscn'), `[gd_scene]\n`);
  writeFileSync(
    join(root, 'game', 'scenes', 'index.json'),
    JSON.stringify({ scenes: [{ id, resPath: `res://game/scenes/${id}/scene.tscn` }] }),
  );
  mkdirSync(join(root, 'modules', 'system.demo', 'src'), { recursive: true });
  writeFileSync(
    join(root, 'modules', 'system.demo', 'src', 'demo.gd'),
    withWiring ? `const SCENE := "res://game/scenes/${id}/scene.tscn"\n` : 'const SCENE := ""\n',
  );
  return { root, id };
}

describe('is the scene actually wired into the game', () => {
  it('says no when only the exported artifacts mention it', () => {
    /**
     * 产物自己会写 `res://game/scenes/<id>/scene.tscn`（README、index.json），
     * 那不叫"游戏在用"。第一版没排除这个目录，五张图全都判成"已接入"——
     * 而游戏里其实还在用调色板画地面。
     */
    const { root, id } = makeProject(false);
    expect(sceneIntegration(root, id).integrated).toBe(false);
  });

  it('says yes when project code references it', () => {
    const { root, id } = makeProject(true);
    const result = sceneIntegration(root, id);
    expect(result.integrated).toBe(true);
    expect(result.references.some((file) => file.includes('demo.gd'))).toBe(true);
  });
});

describe('attach request text', () => {
  it('spells out entry, size, spawn and the markers to print', () => {
    const { root, id } = makeProject(false);
    // 需要一个真场景才能生成需求：直接写一份最小 scene.json
    const sceneDir = join(root, 'game', 'scenes', id);
    writeFileSync(
      join(sceneDir, 'scene.json'),
      JSON.stringify({
        id,
        name: '演武场',
        createdAt: new Date().toISOString(),
        spec: { id, name: '演武场', kind: 'arena', kitId: 'sect-arena' },
        validation: { pass: true, issues: [], metrics: {} },
        traceId: 't',
        attempts: 1,
        svg: '<svg/>',
        layout: {
          id, name: '演武场', kind: 'arena', kitId: 'sect-arena', style: 'cn', seed: 1,
          tileSize: 48, bounds: { width: 40, height: 30 },
          palette: { ground: '#111111', road: '#222222', plaza: '#333333', water: '#444444', green: '#555555' },
          terrain: {}, roads: [], lots: [], buildings: [], props: [],
          anchors: [{ id: 'spawn', kind: 'spawn', at: [20, 15] }],
          interactions: [], walls: [], gates: [], cliffs: [], ramps: [], terraces: [], coastSide: null,
        },
      }),
    );
    const plan = sceneAttachPrompt(root, id);
    expect(plan.title).toContain('演武场');
    expect(plan.prompt).toContain(`res://game/scenes/${id}/scene.tscn`);
    expect(plan.prompt).toContain('1920×1440px');
    expect(plan.prompt).toContain('(20, 15)');
    expect(plan.prompt).toContain('GAMEDREAM_ARENA_SCENE');
    // 不许改地编资产这件事必须写在需求里
    expect(plan.prompt).toContain('不要修改这个目录');
  });
});
