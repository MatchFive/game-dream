import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editScene, loadScene, saveScene, type StoredScene } from '../src/scenes.js';

/**
 * 人改布局：拖一栋房子、转一个门。
 *
 * 这是"agent 出的图人改不动"的那个缺口——以前只能重新生成，而重生成会把
 * 已经对的部分也换掉。这里保证：挪了就是挪了、门跟着房子走、明显不对的位置要么拒绝。
 */
const freshRoot = (): string => mkdtempSync(join(tmpdir(), 'gamedream scene edit '));

function seed(root: string): StoredScene {
  const scene: StoredScene = {
    id: 'demo',
    name: '演示场景',
    createdAt: new Date().toISOString(),
    spec: { name: '演示场景', kind: 'town', kitId: 'village-cn' } as StoredScene['spec'],
    layout: {
      id: 'demo',
      name: '演示场景',
      kind: 'town',
      kitId: 'village-cn',
      style: 'chinese',
      seed: 1,
      tileSize: 12,
      bounds: { width: 24, height: 20 },
      palette: { ground: '#eee', road: '#ddd', water: '#abc' },
      roads: [],
      lots: [{ id: 'water-1', kind: 'water', rect: { x: 18, y: 0, w: 6, h: 20 } }],
      walls: [],
      cliffs: [],
      ramps: [],
      gates: [],
      terraces: [],
      coastSide: null,
      props: [],
      anchors: [],
      interactions: [
        { id: 'in-1', kind: 'enter', building: 'b1', at: [10, 4], radius: 2 },
      ],
      buildings: [
        {
          id: 'b1',
          prefab: 'house-small',
          role: 'shop',
          rect: { x: 4, y: 6, w: 6, h: 5 },
          facing: 0,
          entrance: [7, 5],
          color: '#ccc',
          roof: '#999',
          floors: 2,
          elevation: 0,
          band: 'street',
        },
        {
          id: 'b2',
          prefab: 'tavern',
          role: 'tavern',
          rect: { x: 12, y: 6, w: 6, h: 5 },
          facing: 2,
          entrance: [15, 11],
          color: '#ccc',
          roof: '#999',
          floors: 2,
          elevation: 0,
          band: 'street',
        },
      ],
    } as StoredScene['layout'],
    validation: { pass: true, metrics: {}, issues: [] },
    svg: '<svg/>',
    traceId: 'trace-1',
    attempts: 1,
  };
  mkdirSync(join(root, 'game', 'scenes', 'demo'), { recursive: true });
  return saveScene(root, scene);
}

describe('scene edit', () => {
  it('moves a building and re-derives its entrance', () => {
    const root = freshRoot();
    seed(root);
    const scene = editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 5, y: 8 });
    const moved = scene.layout.buildings.find((b) => b.id === 'b1')!;
    expect(moved.rect).toMatchObject({ x: 5, y: 8, w: 6, h: 5 });
    // 门朝北 → 门前那一格是上边中点往外一格
    expect(moved.entrance).toEqual([8, 7]);
    // 交互区跟着门走，否则游戏里点了没反应
    expect(scene.layout.interactions[0]?.at).toEqual([8, 7]);
    // 校验没重跑：必须留下标记，界面才不会继续挂绿点
    expect(scene.edited?.ops).toBe(1);
  });

  it('moves the entrance to the new edge when the facing changes', () => {
    const root = freshRoot();
    seed(root);
    const scene = editScene(root, 'demo', { op: 'face', buildingId: 'b1', facing: 2 });
    const building = scene.layout.buildings.find((b) => b.id === 'b1')!;
    expect(building.facing).toBe(2);
    // 南面：x + w/2，y + h
    expect(building.entrance).toEqual([7, 11]);
  });

  it('persists the edit and re-renders the preview svg', () => {
    const root = freshRoot();
    seed(root);
    editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 2, y: 2 });
    const reloaded = loadScene(root, 'demo')!;
    expect(reloaded.layout.buildings.find((b) => b.id === 'b1')?.rect).toMatchObject({ x: 2, y: 2 });
    const svg = readFileSync(join(root, 'game', 'scenes', 'demo', 'scene.svg'), 'utf8');
    expect(svg.length).toBeGreaterThan(100);
    expect(svg).toContain('<svg');
  });

  it('records a human-edit trace', () => {
    const root = freshRoot();
    seed(root);
    editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 2, y: 2 });
    const traceFile = join(root, '.gamedream', 'studio', 'traces.jsonl');
    expect(existsSync(traceFile)).toBe(true);
    const last = JSON.parse(readFileSync(traceFile, 'utf8').trim().split('\n').pop()!) as {
      origin: string;
      steps: Array<{ summary: string }>;
    };
    expect(last.origin).toBe('human-edit');
    expect(last.steps[0]?.summary).toContain('move b1');
  });

  it('refuses to move a building out of bounds', () => {
    const root = freshRoot();
    seed(root);
    expect(() => editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 20, y: 2 }))
      .toThrow(/超出边界/);
  });

  it('refuses to stack two buildings', () => {
    const root = freshRoot();
    seed(root);
    expect(() => editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 13, y: 6 }))
      .toThrow(/重叠/);
  });

  it('refuses to move a building into the water', () => {
    const root = freshRoot();
    seed(root);
    // 17..23 落进 18..24 的水面里（y=13 避开 b2；再往右就出界了，那是另一条错误）
    expect(() => editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 17, y: 13 }))
      .toThrow(/水面/);
  });

  it('refuses a move that blocks another building\'s door', () => {
    /**
     * 最典型的人为失误：把房子挪到别人门口。几何上都合法（不重叠、不在水里），
     * 但那栋楼的门就被堵死了——允许它落盘等于让人手动把场景改坏还看不出来。
     */
    const root = freshRoot();
    seed(root);
    expect(() => editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 12, y: 11 }))
      .toThrow(/门走不到/);
  });

  it('re-runs the gate after a valid edit and stores the fresh result', () => {
    const root = freshRoot();
    seed(root);
    const scene = editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 5, y: 13 });
    // 挪开之后门仍然走得到：校验是真跑过的，不是把旧结果抄一遍
    expect(scene.validation.pass).toBe(true);
    expect(scene.validation.issues).toEqual([]);
    expect(scene.edited?.ops).toBe(1);
    const reloaded = loadScene(root, 'demo')!;
    expect(reloaded.validation.pass).toBe(true);
  });

  it('keeps the original layout when an edit is rejected', () => {
    const root = freshRoot();
    seed(root);
    expect(() => editScene(root, 'demo', { op: 'move', buildingId: 'b1', x: 13, y: 6 })).toThrow();
    const reloaded = loadScene(root, 'demo')!;
    expect(reloaded.layout.buildings.find((b) => b.id === 'b1')?.rect).toMatchObject({ x: 4, y: 6 });
    expect(reloaded.edited).toBeUndefined();
  });
});
