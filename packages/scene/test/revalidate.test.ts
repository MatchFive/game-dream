import { describe, expect, it } from 'vitest';
import {
  floodFrom,
  rebuildWalkableGrid,
  revalidateLayout,
  type SceneLayout,
  type SceneSpec,
} from '../src/index.js';

/**
 * 从落盘的 layout 反推"能不能走"，再跑一遍闸门。
 *
 * 这条路的用途：人拖过房子之后，原来的 validation 已经过期。要么显示"不知道"，
 * 要么想办法重算——这里是后者。只有"哪些格子不能站"需要反推（水/墙/崖/建筑），
 * 道路不用画（空地本来就能走），所以误差小。
 */
const spec: SceneSpec = {
  id: 'demo',
  name: '演示',
  kind: 'village',
  preset: 'center',
  kitId: 'village-en',
  seed: 1,
  tileSize: 32,
  bounds: { width: 24, height: 20 },
  required: [],
  palette: { ground: '#eee', road: '#ddd', water: '#abc' },
} as unknown as SceneSpec;

function layout(patch: Partial<SceneLayout> = {}): SceneLayout {
  return {
    id: 'demo',
    name: '演示',
    kind: 'village',
    kitId: 'village-en',
    style: 'euro',
    seed: 1,
    tileSize: 32,
    bounds: { width: 24, height: 20 },
    palette: { ground: '#eee', road: '#ddd', water: '#abc' },
    roads: [],
    lots: [],
    buildings: [
      {
        id: 'b1',
        prefab: 'house',
        role: 'house',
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
        prefab: 'house',
        role: 'house',
        rect: { x: 14, y: 6, w: 6, h: 5 },
        facing: 0,
        entrance: [17, 5],
        color: '#ccc',
        roof: '#999',
        floors: 2,
        elevation: 0,
        band: 'street',
      },
    ],
    props: [],
    anchors: [{ id: 'spawn', kind: 'spawn', at: [2, 2] }],
    interactions: [],
    walls: [],
    gates: [],
    cliffs: [],
    ramps: [],
    terraces: [],
    coastSide: null,
    ...patch,
  } as SceneLayout;
}

describe('revalidate from layout', () => {
  it('marks water, walls, cliffs and buildings as not walkable', () => {
    const grid = rebuildWalkableGrid(layout({
      lots: [{ id: 'w', kind: 'water', rect: { x: 18, y: 0, w: 6, h: 4 } }],
      walls: [{ id: 'wall-1', rect: { x: 0, y: 15, w: 24, h: 1 } }],
      cliffs: [{ id: 'cliff-1', rect: { x: 0, y: 18, w: 10, h: 1 } }],
    }));
    expect(grid.walkable(19, 2)).toBe(false); // 水
    expect(grid.walkable(3, 15)).toBe(false); // 墙
    expect(grid.walkable(3, 18)).toBe(false); // 崖
    expect(grid.walkable(5, 7)).toBe(false); // 建筑
    expect(grid.walkable(2, 2)).toBe(true); // 空地
  });

  it('lets a ramp cut through a cliff', () => {
    const grid = rebuildWalkableGrid(layout({
      cliffs: [{ id: 'cliff-1', rect: { x: 0, y: 18, w: 10, h: 1 } }],
      ramps: [{ id: 'ramp-1', rect: { x: 4, y: 18, w: 2, h: 1 } }],
    }));
    expect(grid.walkable(2, 18)).toBe(false);
    expect(grid.walkable(4, 18)).toBe(true);
  });

  /**
   * 回归：Grid.get() 对越界返回 'empty'，而 'empty' 是能走的。
   * 一开始没挡边界，连通域从地图边缘一路溢出去，跑出 Set maximum size exceeded。
   */
  it('keeps the flood fill inside the map', () => {
    const grid = rebuildWalkableGrid(layout({ buildings: [] }));
    const seen = floodFrom(grid, [0, 0]);
    expect(seen.size).toBe(24 * 20);
  });

  it('passes when every door is reachable', () => {
    const result = revalidateLayout(layout(), spec);
    expect(result.pass).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('flags a door that got walled in', () => {
    const result = revalidateLayout(
      layout({ walls: [{ id: 'wall-1', rect: { x: 7, y: 5, w: 1, h: 1 } }] }),
      spec,
    );
    expect(result.pass).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('blocked-entrance');
  });

  it('flags a door that is walkable but cut off', () => {
    // 把 b1 整个围起来：门口那格能站，但四周都是墙，走不过去
    const result = revalidateLayout(
      layout({
        walls: [
          { id: 'w1', rect: { x: 3, y: 4, w: 9, h: 1 } },
          { id: 'w2', rect: { x: 3, y: 12, w: 9, h: 1 } },
          { id: 'w3', rect: { x: 3, y: 4, w: 1, h: 9 } },
          { id: 'w4', rect: { x: 11, y: 4, w: 1, h: 9 } },
        ],
      }),
      spec,
    );
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toContain('unreachable');
  });
});
