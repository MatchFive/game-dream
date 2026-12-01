import type {
  Anchor,
  Building,
  Gate,
  Interaction,
  Kit,
  Lot,
  Prefab,
  Rect,
  Road,
  SceneLayout,
  SceneProp,
  SceneSpec,
  WallSegment,
} from './schema.js';
import { Grid } from './grid.js';
import { createRng, weightedPick } from './rng.js';
import type { SceneBuildResult } from './layout.js';

/**
 * 演武场 / 擂台 / Boss 场：一块能打的空地，不是一条街。
 *
 * 为什么不能复用聚落求解器：那套代码的前提是"地块临街、建筑连排"，
 * 于是任何 prompt 都会被解成街区——演武场 prompt 跑出来是 36 栋房 + 43% 绿地。
 * 换 kit 只能换画风，换不掉这层语法。这里换的是语法：
 *
 *   中心一块石台（可打）→ 四条甬道通到台前 → 外圈摆低矮建筑 → 最外圈石墙与门
 *
 * 指标口径也不同：聚落看"临街率 / 共墙率"，这里看"空地占比 / 走到台前的路"。
 */

const MARGIN = 3;

/** 四条边。facing 用 0=北 1=东 2=南 3=西（正门朝哪边）。 */
const SIDES = [0, 1, 2, 3] as const;

export function buildArenaScene(spec: SceneSpec, kit: Kit): SceneBuildResult {
  const rng = createRng(spec.seed);
  const { width: W, height: H } = spec.bounds;
  const grid = new Grid(W, H);
  const roads: Road[] = [];
  const lots: Lot[] = [];
  const buildings: Building[] = [];
  const props: SceneProp[] = [];
  const anchors: Anchor[] = [];
  const interactions: Interaction[] = [];
  const walls: WallSegment[] = [];
  const gates: Gate[] = [];

  // 1. 场地。center：一块中心石台；twin：南北两座方台对峙，中间一条走廊。
  const twin = spec.preset === 'twin';
  // ring：中心台外面再套一圈环形甬道——跑圈/风筝打法的场地
  const ring = spec.preset === 'ring';
  const shortSide = Math.min(W, H);
  const plazas: Rect[] = [];
  if (!twin) {
    // ring 的中心台小一圈：外面还要套一条环形道，台子太大就挤到一起了
    const plazaW = clamp(Math.round(shortSide * (ring ? 0.32 : 0.46)), 10, 34);
    const plazaH = clamp(Math.round(shortSide * (ring ? 0.3 : 0.4)), 10, 30);
    plazas.push({
      x: Math.floor((W - plazaW) / 2),
      y: Math.floor((H - plazaH) / 2),
      w: plazaW,
      h: plazaH,
    });
  } else {
    // 两座方台各占不到三分之一，中间那段是主战场——"对峙"这个结构靠间距表达
    const size = clamp(Math.round(shortSide * 0.3), 10, 22);
    const inset = Math.max(MARGIN + 2, Math.round(H * 0.12));
    plazas.push({ x: Math.floor((W - size) / 2), y: inset, w: size, h: size });
    plazas.push({ x: Math.floor((W - size) / 2), y: H - inset - size, w: size, h: size });
  }
  plazas.forEach((rect, index) => {
    grid.fill(rect.x, rect.y, rect.w, rect.h, 'plaza');
    const id = plazas.length === 1 ? 'plaza-center' : index === 0 ? 'plaza-north' : 'plaza-south';
    lots.push({ id, kind: 'plaza', rect });
  });
  const plaza = plazas[0];
  const midX = Math.floor(W / 2);
  const midY = Math.floor(H / 2);
  // 甬道与门洞的中线：单台对着台心，双台对着图心（两台之间那条走廊）。
  // 单台别用 midX——W 和台宽奇偶不同时会差一格，门和路就对不齐。
  const laneX = twin ? midX : plaza.x + Math.floor(plaza.w / 2);
  const laneY = twin ? midY : plaza.y + Math.floor(plaza.h / 2);

  // 2. 四条甬道：从四边通到台前。道路宽度决定门洞宽度，两边必须是同一个数。
  const avenueW = clamp(spec.roads.mainWidth, 3, 6);
  // 单台：四边都通到台前。双台：南北各一段 + 中间连接段，东西向从走廊两侧进来。
  const avenues: Array<{ id: string; points: Array<[number, number]> }> = twin
    ? [
        { id: 'avenue-n', points: [[midX, MARGIN], [midX, plazas[0].y]] },
        { id: 'avenue-c', points: [[midX, plazas[0].y + plazas[0].h], [midX, plazas[1].y]] },
        { id: 'avenue-s', points: [[midX, plazas[1].y + plazas[1].h], [midX, H - MARGIN - 1]] },
        { id: 'avenue-w', points: [[MARGIN, midY], [plazas[0].x, midY]] },
        { id: 'avenue-e', points: [[plazas[0].x + plazas[0].w, midY], [W - MARGIN - 1, midY]] },
      ]
    : [
        { id: 'avenue-n', points: [[laneX, MARGIN], [laneX, plaza.y]] },
        { id: 'avenue-s', points: [[laneX, plaza.y + plaza.h], [laneX, H - MARGIN - 1]] },
        { id: 'avenue-w', points: [[MARGIN, laneY], [plaza.x, laneY]] },
        { id: 'avenue-e', points: [[plaza.x + plaza.w, laneY], [W - MARGIN - 1, laneY]] },
      ];
  for (const avenue of avenues) {
    roads.push({ id: avenue.id, kind: 'main', width: avenueW, points: avenue.points });
    forEachCell(avenue.points, (x, y) => {
      grid.fill(x - Math.floor((avenueW - 1) / 2), y, avenueW, 1, 'road');
    });
  }
  // 台面也要能走：石台本身不是障碍，玩家要能站到台前、台上
  grid.fill(plaza.x, plaza.y, plaza.w, plaza.h, 'plaza');

  if (ring) {
    // 环形道：把中心台向外扩一圈，四条边各铺一条。放射甬道横穿它，
    // 所以内外是通的；建筑摆在这圈之外（rectFree 会拒绝 road），自然围成一圈院墙。
    //
    // 两个比例是看截图调出来的：
    // - 间距只留 6 格时，台和环在缩略图里糊成一整块灰（两者材质又接近）；
    //   拉开到短边的 1/8，中间的夯土带才读得出来。
    // - 环宽比主甬道窄两格：环道的语义是"绕着跑的路"，铺到 3 格宽更像平台。
    const gap = clamp(Math.round(shortSide * 0.125), 5, 10);
    const ringW = clamp(avenueW - 2, 2, 4);
    const x0 = plaza.x - gap;
    const y0 = plaza.y - gap;
    const x1 = plaza.x + plaza.w + gap;
    const y1 = plaza.y + plaza.h + gap;
    const segments: Array<{ id: string; points: Array<[number, number]> }> = [
      { id: 'ring-n', points: [[x0, y0], [x1, y0]] },
      { id: 'ring-s', points: [[x0, y1], [x1, y1]] },
      { id: 'ring-w', points: [[x0, y0], [x0, y1]] },
      { id: 'ring-e', points: [[x1, y0], [x1, y1]] },
    ];
    const half = Math.floor((ringW - 1) / 2);
    for (const segment of segments) {
      roads.push({ id: segment.id, kind: 'street', width: ringW, points: segment.points });
      const [from, to] = segment.points;
      if (from[1] === to[1]) {
        // 横段：以 y 为中心上下各铺半宽
        grid.fill(x0, from[1] - half, x1 - x0 + 1, ringW, 'road');
      } else {
        // 竖段：以 x 为中心左右各铺半宽
        grid.fill(from[0] - half, y0, ringW, y1 - y0 + 1, 'road');
      }
    }
  }

  /**
   * 2.5 水塘。
   *
   * spec 里一直写着 `water: pond`（「九天雷池」的名字就来自它），但演武场这条
   * 求解路径**从来没读过这个字段**——场景里的"雷池"只有名字，图上一个水格都没有。
   * 聚落那条路有自己的水系逻辑，这里补一小块就够：演武场不需要河网，需要一个能
   * 认出来的水面。
   *
   * 位置在四角里找一块**空**地（不碰甬道/广场/环道），周围留一格缓冲，
   * 免得把某条路掐断——水面不可走，堵在通道上就是死局。
   */
  if (spec.water !== 'none') {
    const pondW = clamp(Math.round(shortSide * (spec.water === 'river' ? 0.3 : 0.2)), 4, 12);
    const pondH = clamp(Math.round(pondW * 0.75), 3, 9);
    // 从想要的尺寸往小试：环形道离中心台只有短边的 1/8，大池塘在角上放不下。
    // 与其"放不下就不放"（水塘凭空消失），不如缩到能放下的最大尺寸——
    // 3 格宽的水面在俯视图里也认得出是水。
    const spot = (() => {
      for (let w = pondW; w >= 3; w -= 1) {
        const h = Math.max(3, Math.round(w * 0.75));
        const corners: Rect[] = [
          { x: MARGIN + 1, y: MARGIN + 1, w, h },
          { x: W - MARGIN - 1 - w, y: MARGIN + 1, w, h },
          { x: MARGIN + 1, y: H - MARGIN - 1 - h, w, h },
          { x: W - MARGIN - 1 - w, y: H - MARGIN - 1 - h, w, h },
        ];
        const fit = corners.find((rect) => emptyRect(grid, rect, 1));
        if (fit) return fit;
      }
      return undefined;
    })();
    if (spot) {
      grid.fill(spot.x, spot.y, spot.w, spot.h, 'water');
      lots.push({ id: 'pond', kind: 'water', rect: spot });
    }
  }

  // 3. 中心建筑：最大的一栋 civic 放到台上（演武台 / 擂台）。
  const platform = pickPlatform(kit);
  let buildingIndex = 0;
  const commit = (
    prefab: Prefab,
    rect: Rect,
    facing: number,
    typology: Building['typology'],
  ): boolean => {
    if (!rectFree(grid, rect)) return false;
    const entrance = entranceFor(rect, facing);
    if (!grid.walkable(entrance[0], entrance[1])) return false;
    grid.fill(rect.x, rect.y, rect.w, rect.h, 'building');
    // 把门口那一格占住：不然后面一栋可以盖在人家门上，造出"门被堵死"的楼。
    // 标成 road 是让 rectFree 拒绝它（那里只接受 empty/plaza），同时它本来就该能走。
    grid.fill(entrance[0], entrance[1], 1, 1, 'road');
    const building: Building = {
      id: `building-${buildingIndex}`,
      prefab: prefab.id,
      role: prefab.role,
      rect,
      facing,
      entrance,
      color: prefab.color,
      roof: prefab.roof,
      // 演武场没有天际线：一两层就够了，楼高会挡住场地
      floors: rng.int(1, 2),
      typology,
      elevation: 0,
      band: 'yard',
    };
    buildingIndex += 1;
    buildings.push(building);
    for (const interaction of prefab.interactions) {
      interactions.push({
        id: `interaction-${interactions.length}`,
        kind: interaction.kind,
        building: building.id,
        at: entrance,
        radius: interaction.radius,
        label: prefab.id,
      });
    }
    return true;
  };

  if (platform) {
    // 每座广场正中放一座台：双台对峙时两座台都朝南，正门对着主甬道
    for (const rect of plazas) {
      const w = clamp(Math.round(rect.w * 0.42), platform.footprint.minWidth, Math.min(platform.footprint.maxWidth, rect.w - 4));
      const h = clamp(Math.round(rect.h * 0.42), platform.footprint.minHeight, Math.min(platform.footprint.maxHeight, rect.h - 4));
      commit(platform, {
        x: rect.x + Math.floor((rect.w - w) / 2),
        y: rect.y + Math.floor((rect.h - h) / 2),
        w,
        h,
      }, 2, 'standalone');
    }
  }

  // 4. 外圈建筑带：每条边一排，正门朝场地内。
  //    这一排是"场子的边界"，也是密度的来源——只有中心台的话会像空地没画完。
  const pool = kit.prefabs.filter((prefab) => prefab.id !== platform?.id);
  if (pool.length > 0) {
    // 双台的南北被两座台占了，建筑只沿东西两侧排，中间留出对峙的空当
    for (const side of twin ? ([1, 3] as const) : SIDES) ringOnSide(side);
  }

  function ringOnSide(side: (typeof SIDES)[number]): void {
    const span = side === 0 || side === 2 ? W : H;
    let cursor = MARGIN;
    while (cursor < span - MARGIN - 3) {
      const prefab = weightedPick(pool, rng);
      const maxW = Math.min(prefab.footprint.maxWidth, span - MARGIN - cursor);
      const minW = Math.min(prefab.footprint.minWidth, maxW);
      if (maxW < 3 || minW < 3) break;
      const w = rng.int(minW, maxW);
      const h = rng.int(prefab.footprint.minHeight, prefab.footprint.maxHeight);
      // 顶边与底边沿 x 排，左右两边沿 y 排；先试当前位置，挪一格再试，最多挪三格
      let placed = false;
      for (let nudge = 0; nudge < 3 && !placed; nudge += 1) {
        const rect = side === 0
          ? { x: cursor + nudge, y: MARGIN, w, h }
          : side === 2
            ? { x: cursor + nudge, y: H - MARGIN - h, w, h }
            : side === 3
              ? { x: MARGIN, y: cursor + nudge, w, h }
              : { x: W - MARGIN - w, y: cursor + nudge, w, h };
        if (rect.x + rect.w > W - MARGIN || rect.y + rect.h > H - MARGIN) break;
        // 正面朝场地内；石台四周留一格走道，别把甬道口堵死
        placed = commit(prefab, rect, side === 0 ? 2 : side === 2 ? 0 : side === 3 ? 1 : 3, 'standalone');
      }
      cursor += w + 1;
    }
  }

  // 5. 石墙 + 门洞：四边各一段，甬道穿过的地方留口。
  //    墙必须在最外圈、门必须在甬道上——门不开在路上的城墙，等于把人关在里面。
  if (spec.walls.enabled !== false) {
    const inset = 1;
    const thickness = Math.max(1, spec.walls.thickness);
    const x0 = inset;
    const y0 = inset;
    const x1 = W - inset;
    const y1 = H - inset;
    const gateWidth = avenueW + 2;
    const strip = (id: string, rect: Rect): void => {
      if (rect.w <= 0 || rect.h <= 0) return;
      walls.push({ id, rect });
      grid.fill(rect.x, rect.y, rect.w, rect.h, 'wall');
    };
    // 上下墙按 x 切：门洞在甬道中线两侧 gateWidth/2（单台=台心，双台=图心）
    const halfGate = Math.floor(gateWidth / 2);
    strip('wall-n-w', { x: x0, y: y0, w: laneX - halfGate - x0, h: thickness });
    strip('wall-n-e', { x: laneX + halfGate + 1, y: y0, w: x1 - (laneX + halfGate + 1), h: thickness });
    strip('wall-s-w', { x: x0, y: y1 - thickness, w: midX - halfGate - x0, h: thickness });
    strip('wall-s-e', { x: midX + halfGate + 1, y: y1 - thickness, w: x1 - (midX + halfGate + 1), h: thickness });
    // 左右墙按 y 切：门洞在 cy 两侧
    strip('wall-w-n', { x: x0, y: y0 + thickness, w: thickness, h: laneY - halfGate - (y0 + thickness) });
    strip('wall-w-s', { x: x0, y: laneY + halfGate + 1, w: thickness, h: y1 - thickness - (laneY + halfGate + 1) });
    strip('wall-e-n', { x: x1 - thickness, y: y0 + thickness, w: thickness, h: midY - halfGate - (y0 + thickness) });
    strip('wall-e-s', { x: x1 - thickness, y: midY + halfGate + 1, w: thickness, h: y1 - thickness - (midY + halfGate + 1) });

    const gateAt = (id: string, at: [number, number], facing: number): void => {
      gates.push({ id, at, width: gateWidth, facing });
      // 门洞本身必须是能走的：先当路面铺一次，墙才拦不住人
      grid.fill(at[0] - (facing === 0 || facing === 2 ? halfGate : 0), at[1] - (facing === 1 || facing === 3 ? halfGate : 0), facing === 0 || facing === 2 ? gateWidth : thickness, facing === 1 || facing === 3 ? gateWidth : thickness, 'road');
    };
    gateAt('gate-n', [laneX, y0], 0);
    gateAt('gate-s', [laneX, y1 - thickness], 2);
    gateAt('gate-w', [x0, laneY], 3);
    gateAt('gate-e', [x1 - thickness, laneY], 1);
    // 门洞补回可走的格子：拆墙时上面已经把洞挖出来了，这里再铺一次路面，
    // 防止厚度方向留下 'wall' 残格
    for (const avenue of avenues) {
      forEachCell(avenue.points, (x, y) => {
        grid.fill(x - Math.floor((avenueW - 1) / 2), y, avenueW, 1, 'road');
      });
    }
  }

  // 6. 道具：台角四盏灯、墙根几堆碎石、场边几棵树。
  //    道具不进台面中央——那是要留出来打的地方。
  // 和聚落那边同一条规则：按视觉占地（2×2）占位，不是按一格。
  // 演武场的台角灯贴得近，1 格判重会让四盏灯互相盖住一半。
  const addProp = (type: SceneProp['type'], x: number, y: number, size = 2): boolean => {
    // 同上：贴图向上溢出到 y-1，垂直要占 size+1 格
    for (let dy = -1; dy < size; dy += 1) {
      for (let dx = 0; dx < size; dx += 1) {
        const cx = x + dx;
        const cy = y + dy;
        if (!grid.inside(cx, cy) || cx < 0 || cy < 0 || cx >= W || cy >= H) return false;
        if (props.some((prop) => {
          const [w, h] = prop.footprint ?? [1, 1];
          return cx >= prop.at[0] && cx < prop.at[0] + w && cy >= prop.at[1] && cy < prop.at[1] + h;
        })) return false;
      }
    }
    props.push({ id: `prop-${props.length}`, type, at: [x, y], footprint: [size, size] });
    return true;
  };
  for (const rect of plazas) {
    const rx = rect.x + Math.floor(rect.w / 2);
    const ry = rect.y + Math.floor(rect.h / 2);
    for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
      addProp('lamp', rx + dx * (Math.floor(rect.w / 2) - 1), ry + dy * (Math.floor(rect.h / 2) - 1));
    }
  }
  const decor = Math.round(60 * (spec.decor ?? 0.5) + 20);
  for (let i = 0; i < decor; i += 1) {
    const x = rng.int(MARGIN, W - MARGIN - 1);
    const y = rng.int(MARGIN, H - MARGIN - 1);
    if (grid.get(x, y) !== 'empty') continue;
    const roll = rng.next();
    addProp(roll < 0.45 ? 'tree' : roll < 0.7 ? 'crate' : roll < 0.9 ? 'flower' : 'sign', x, y);
  }

  // 7. 锚点：南门进场，北门出关，每座台心一个 poi。
  const spawn = snapWalkable(grid, [laneX, H - MARGIN - 2], [0, -1]);
  const exit = snapWalkable(grid, [laneX, MARGIN + 1], [0, 1]);
  anchors.push({ id: 'anchor-spawn', kind: 'spawn', at: spawn, label: 'arena entrance' });
  anchors.push({ id: 'anchor-exit', kind: 'exit', at: exit, label: 'arena exit' });
  plazas.forEach((rect, index) => {
    anchors.push({
      id: plazas.length === 1 ? 'anchor-plaza' : `anchor-plaza-${index + 1}`,
      kind: 'poi',
      at: [rect.x + Math.floor(rect.w / 2), rect.y + Math.floor(rect.h / 2)],
      label: 'fighting ground',
    });
  });

  const layout: SceneLayout = {
    id: spec.id,
    name: spec.name,
    kind: spec.kind,
    kitId: kit.id,
    style: kit.style,
    seed: spec.seed,
    tileSize: spec.tileSize,
    bounds: { width: W, height: H },
    palette: kit.palette,
    terrain: spec.terrain,
    roads,
    lots,
    buildings,
    props,
    anchors,
    interactions,
    walls,
    gates,
    cliffs: [],
    ramps: [],
    terraces: [],
    coastSide: null,
  };

  return { layout, grid };
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return Math.max(1, max);
  return Math.min(max, Math.max(min, value));
}

/** 整块（含一圈缓冲）都是空地：水塘只能放在这种地方，碰到路就把通道掐断了 */
function emptyRect(grid: Grid, rect: Rect, pad = 0): boolean {
  if (rect.w <= 0 || rect.h <= 0) return false;
  const x0 = rect.x - pad;
  const y0 = rect.y - pad;
  const x1 = rect.x + rect.w - 1 + pad;
  const y1 = rect.y + rect.h - 1 + pad;
  if (!grid.inside(x0, y0) || !grid.inside(x1, y1)) return false;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (grid.get(x, y) !== 'empty') return false;
    }
  }
  return true;
}

function rectFree(grid: Grid, rect: Rect): boolean {
  if (rect.w <= 0 || rect.h <= 0) return false;
  if (!grid.inside(rect.x, rect.y) || !grid.inside(rect.x + rect.w - 1, rect.y + rect.h - 1)) return false;
  for (let y = rect.y; y < rect.y + rect.h; y += 1) {
    for (let x = rect.x; x < rect.x + rect.w; x += 1) {
      if (grid.get(x, y) !== 'empty' && grid.get(x, y) !== 'plaza') return false;
    }
  }
  return true;
}

/** 正门那一格：朝 0=北 2=南 时在上下边中点，1=东 3=西 时在左右边中点。 */
function entranceFor(rect: Rect, facing: number): [number, number] {
  if (facing === 0) return [rect.x + Math.floor(rect.w / 2), rect.y - 1];
  if (facing === 2) return [rect.x + Math.floor(rect.w / 2), rect.y + rect.h];
  if (facing === 1) return [rect.x + rect.w, rect.y + Math.floor(rect.h / 2)];
  return [rect.x - 1, rect.y + Math.floor(rect.h / 2)];
}

/** 中心台：kit 里面积最大的 civic/landmark。没有就用最大的一栋。 */
function pickPlatform(kit: Kit): Prefab | undefined {
  const area = (prefab: Prefab): number =>
    ((prefab.footprint.minWidth + prefab.footprint.maxWidth) / 2)
    * ((prefab.footprint.minHeight + prefab.footprint.maxHeight) / 2);
  const civic = kit.prefabs.filter((prefab) => prefab.role === 'civic' || prefab.role === 'landmark');
  const pool = civic.length > 0 ? civic : kit.prefabs;
  return [...pool].sort((a, b) => area(b) - area(a))[0];
}

function forEachCell(points: Array<[number, number]>, visit: (x: number, y: number) => void): void {
  points.forEach((point, index) => {
    const next = points[index + 1];
    if (!next) {
      visit(point[0], point[1]);
      return;
    }
    const [x0, y0] = point;
    const [x1, y1] = next;
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    for (let step = 0; step <= steps; step += 1) {
      const t = steps === 0 ? 0 : step / steps;
      visit(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t));
    }
  });
}

/** 从给定点往 dir 方向找最近的能走格；找不到就原地返回。 */
function snapWalkable(grid: Grid, at: [number, number], dir: [number, number]): [number, number] {
  if (grid.walkable(at[0], at[1])) return at;
  for (let step = 1; step < Math.max(grid.width, grid.height); step += 1) {
    const x = at[0] + dir[0] * step;
    const y = at[1] + dir[1] * step;
    if (!grid.inside(x, y)) break;
    if (grid.walkable(x, y)) return [x, y];
  }
  return at;
}
