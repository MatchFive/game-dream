import { Grid } from './grid.js';
import { validateScene, type SceneValidation } from './validate.js';
import type { SceneLayout, SceneSpec } from './schema.js';

/**
 * 从**持久化的 layout** 反推"能不能走"，再跑一遍质量闸门。
 *
 * 为什么需要：人拖过一栋房子之后，`validation` 是求解那一刻的结果，已经过期。
 * 界面只能显示"校验已过期"——这很诚实，但用户没法知道"我这一挪到底有没有把门堵死"。
 *
 * 关键点：`walkable` 只需要知道**哪里不能站**（水、墙、崖、建筑），
 * 不需要把道路画出来——空地本来就是可走的。所以不用复刻求解器的画路逻辑，
 * 反推的误差就小得多。能站之后，从出生点做一次连通域，就是"走得到"。
 */

/** 不可走的地方：水面（lot）、城墙、崖壁、建筑。坡道是路，压过崖壁。 */
export function rebuildWalkableGrid(layout: SceneLayout): Grid {
  const grid = new Grid(layout.bounds.width, layout.bounds.height);
  for (const lot of layout.lots) {
    if (lot.kind === 'water') grid.fill(lot.rect.x, lot.rect.y, lot.rect.w, lot.rect.h, 'water');
  }
  for (const wall of layout.walls) {
    grid.fill(wall.rect.x, wall.rect.y, wall.rect.w, wall.rect.h, 'wall');
  }
  for (const cliff of layout.cliffs) {
    grid.fill(cliff.rect.x, cliff.rect.y, cliff.rect.w, cliff.rect.h, 'cliff');
  }
  // 城墙上的门洞已经从墙矩形里扣掉了，坡道则要盖回崖壁上
  for (const ramp of layout.ramps) {
    grid.fill(ramp.rect.x, ramp.rect.y, ramp.rect.w, ramp.rect.h, 'road');
  }
  for (const building of layout.buildings) {
    grid.fill(building.rect.x, building.rect.y, building.rect.w, building.rect.h, 'building');
  }
  return grid;
}

/** 从哪儿开始找连通域：出生点优先，其次路网起点，最后随便找个能站的格子 */
export function startCell(layout: SceneLayout, grid: Grid): [number, number] | undefined {
  const spawn = layout.anchors.find((anchor) => anchor.kind === 'spawn') ?? layout.anchors[0];
  if (spawn && grid.walkable(spawn.at[0], spawn.at[1])) return [spawn.at[0], spawn.at[1]];
  for (const road of layout.roads) {
    for (const point of road.points) {
      if (grid.walkable(point[0], point[1])) return [point[0], point[1]];
    }
  }
  for (let y = 0; y < grid.height; y += 1) {
    for (let x = 0; x < grid.width; x += 1) {
      if (grid.walkable(x, y)) return [x, y];
    }
  }
  return undefined;
}

/** 四邻域连通域；返回 "x,y" 集合（validateScene 用的就是这个形状） */
export function floodFrom(grid: Grid, start: [number, number]): Set<string> {
  const seen = new Set<string>();
  const queue: Array<[number, number]> = [start];
  seen.add(`${start[0]},${start[1]}`);
  const steps = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  while (queue.length > 0) {
    const [x, y] = queue.shift() as [number, number];
    for (const [dx, dy] of steps) {
      const nx = x + dx;
      const ny = y + dy;
      const key = `${nx},${ny}`;
      // 边界要自己挡：Grid.get() 对越界返回 'empty'，而 'empty' 是能走的——
      // 不挡的话连通域会从地图边缘溢出去，一路涨到内存爆掉（实测 RangeError）。
      if (nx < 0 || ny < 0 || nx >= grid.width || ny >= grid.height) continue;
      if (seen.has(key) || !grid.walkable(nx, ny)) continue;
      seen.add(key);
      queue.push([nx, ny]);
    }
  }
  return seen;
}

export interface Revalidation extends SceneValidation {
  /** 生成栅格时发现的问题（不是场景缺陷，是"这个 layout 说不清"） */
  notes?: string[];
}

/**
 * 重新校验一份已经落盘的布局。
 *
 * 用途有两个：人改完布局后判断"有没有把谁堵死"；以及排查"agent 说通过，
 * 但人一看就是走不通"这类分歧。
 */
export function revalidateLayout(layout: SceneLayout, spec: SceneSpec): Revalidation {
  const grid = rebuildWalkableGrid(layout);
  const start = startCell(layout, grid);
  const reachable = start ? floodFrom(grid, start) : new Set<string>();
  const validation = validateScene(layout, spec, (x, y) => grid.walkable(x, y), reachable);
  return start
    ? validation
    : { ...validation, notes: ['no walkable cell: 地图上一个站得住的格子都没有'] };
}
