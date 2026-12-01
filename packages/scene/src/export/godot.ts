import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Kit, SceneLayout } from '../schema.js';
import { findBuiltinKit } from '../kits.js';
import { instanceNodes, prefabScene, type PrefabArt, type PrefabSpec } from './prefabs.js';
import { buildTileLayers, droppedTiles, encodeTileMapData, renderLightTexture, renderPropAtlas, renderTileAtlas, tileSetResource, type TileSource } from './tiles.js';
import { describeTileSource, loadTileSource } from './tile-art.js';

export interface GodotExportResult {
  dir: string;
  files: string[];
  /** 导出摘要，写进 trace 的 export 步骤 */
  summary: Record<string, unknown>;
  /** 交接检查：这份产物能不能直接交给地编 */
  handoff: HandoffCheck[];
}

/**
 * 一条交接检查。
 *
 * 这些不是"能不能跑"的检查（那是导航自检的事），而是"接手的人会不会踩坑"：
 * 瓦片有没有漏格、TileSet 里有没有重复坐标、门是不是被墙/房子占了、
 * 节点名能不能认出来、验收脚本会不会在编辑器里乱跑。
 */
export interface HandoffCheck {
  id: string;
  label: string;
  pass: boolean;
  detail: string;
}

export interface GodotExportOptions {
  /** 给出 kit 时按 kit 的 prefab.nodes 挂节点；不给就按 layout.kitId 找内置套件 */
  kit?: Kit;
  /** 美术素材目录，约定为 <artDir>/<kitId>/<prefabId>.png；给了就用贴图代替色块 */
  artDir?: string;
  /**
   * tile：贴图铺满 footprint（正俯视屋顶图）
   * billboard：贴图等宽、底边对齐 footprint 底边、向上溢出（带立面的 3/4 视图，RPG 常见）
   */
  artStyle?: 'tile' | 'billboard';
  /**
   * 场景在工程里的 res:// 子目录。给空串表示工程根（老行为：scene/ 与 prefabs/ 直接在根下）。
   *
   * 这是"场景属于游戏项目"的关键：同一个 tscn 既可以当成独立工程打开，
   * 也可以放进 `game/scenes/<id>/` 由游戏本体 preload —— 区别只是资源前缀。
   */
  resRoot?: string;
  /** 是否顺手写一份 project.godot（独立工程要，嵌进已有项目时不要） */
  writeProject?: boolean;
  /**
   * 平铺：文件直接放在 outDir 下（scene.tscn / tiles.png / prefabs/），而不是塞进 scene/。
   * 嵌进项目时用平铺——`res://game/scenes/<id>/scene.tscn` 比 `.../scene/scene.tscn` 干净。
   */
  flat?: boolean;
}

/** kit 里某个 prefab 挂了几种节点——摘要与自检都用它当期望值。 */
function kitNodeCount(
  nodes: Map<string, Array<{ type: string }>>,
  prefabId: string,
  type: string,
): number {
  return (nodes.get(prefabId) ?? []).filter((node) => node.type === type).length;
}

/** 读 PNG 的 IHDR 得到尺寸，避免再引一个解码库。 */
function pngSize(file: string): { width: number; height: number } | null {
  try {
    const buffer = readFileSync(file);
    if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } catch {
    return null;
  }
}

interface NavMesh {
  vertices: Array<[number, number]>;
  polygons: number[][];
}

/**
 * 从可行走格生成导航网格：每个可走格一个四边形，顶点按整数坐标去重。
 * 去重是关键——相邻多边形必须共享完全相同的顶点，导航服务器才会把它们连起来。
 */
function buildNavMesh(layout: SceneLayout): NavMesh {
  const blocked = new Set<string>();
  const blockRect = (rect: { x: number; y: number; w: number; h: number }) => {
    for (let y = rect.y; y < rect.y + rect.h; y += 1) {
      for (let x = rect.x; x < rect.x + rect.w; x += 1) blocked.add(`${x},${y}`);
    }
  };
  for (const building of layout.buildings) blockRect(building.rect);
  for (const lot of layout.lots) {
    if (lot.kind === 'water') blockRect(lot.rect);
  }
  // 城墙与崖壁：走不过去的东西必须在导航网格里也走不过去，
  // 否则寻路会"穿墙"直达门口，自检还全是绿的——最坏的那种假通过。
  for (const segment of layout.walls) blockRect(segment.rect);
  for (const cliff of layout.cliffs) blockRect(cliff.rect);
  // 坡道是崖上的路，本来就没被记成崖；万一两者重叠也以坡道为准
  for (const ramp of layout.ramps) {
    for (let y = ramp.rect.y; y < ramp.rect.y + ramp.rect.h; y += 1) {
      for (let x = ramp.rect.x; x < ramp.rect.x + ramp.rect.w; x += 1) blocked.delete(`${x},${y}`);
    }
  }

  const size = layout.tileSize;
  const vertices: Array<[number, number]> = [];
  const index = new Map<string, number>();
  const vertexId = (x: number, y: number): number => {
    const key = `${x},${y}`;
    const existing = index.get(key);
    if (existing !== undefined) return existing;
    const id = vertices.length;
    vertices.push([x * size, y * size]);
    index.set(key, id);
    return id;
  };

  const polygons: number[][] = [];
  for (let y = 0; y < layout.bounds.height; y += 1) {
    for (let x = 0; x < layout.bounds.width; x += 1) {
      if (blocked.has(`${x},${y}`)) continue;
      polygons.push([vertexId(x, y), vertexId(x + 1, y), vertexId(x + 1, y + 1), vertexId(x, y + 1)]);
    }
  }
  return { vertices, polygons };
}

const CHECK_SCRIPT = [
  'extends Node2D',
  '',
  '## 由 GameDream 场景导出器生成：自检节点结构、瓦片层、导航可达性，然后退出。',
  '##',
  '## 这个脚本是"验收夹具"，不是场景内容。它挂在根节点上是为了无头跑一遍；',
  '## 地编在编辑器里打开场景、按 F5 时**什么都不该发生**——以前这里会打印一堆标记',
  '## 然后 get_tree().quit()，等于把人手里的场景关掉了。',
  'func _ready() -> void:',
  '\tif not _is_headless_check():',
  '\t\treturn',
  '\tvar buildings := get_node("Buildings").get_child_count()',
  '\tvar shapes := 0',
  '\tvar entrances := 0',
  '\tvar floors := 0',
  '\tvar lights := 0',
  '\tvar zones := 0',
  '\tvar markers := 0',
  '\tfor child in get_node("Buildings").get_children():',
  '\t\tfloors += int(child.get_meta("floors", 0))',
  '\t\tfor sub in child.get_children():',
  '\t\t\tif sub is CollisionShape2D:',
  '\t\t\t\tshapes += 1',
  '\t\t\telif sub is Marker2D:',
  '\t\t\t\t# Entrance 是导出器加的正门；其余 Marker 是 kit 挂在 prefab 上的路点',
  '\t\t\t\tif sub.name == "Entrance":',
  '\t\t\t\t\tentrances += 1',
  '\t\t\t\telse:',
  '\t\t\t\t\tmarkers += 1',
  '\t\t\telif sub is PointLight2D:',
  '\t\t\t\tlights += 1',
  '\t\t\telif sub is Area2D:',
  '\t\t\t\tzones += 1',
  '\tvar anchors := get_node("Anchors").get_child_count()',
  '\tprint("GAMEDREAM_SCENE_BUILDINGS=%d" % buildings)',
  '\tprint("GAMEDREAM_SCENE_SHAPES=%d" % shapes)',
  '\tprint("GAMEDREAM_SCENE_ENTRANCES=%d" % entrances)',
  '\tprint("GAMEDREAM_SCENE_ANCHORS=%d" % anchors)',
  '\tprint("GAMEDREAM_SCENE_FLOORS=%d" % floors)',
  '\tvar interaction_root := get_node_or_null("Interactions")',
  '\tvar interactions := 0',
  '\tvar kind_text := ""',
  '\tif interaction_root:',
  '\t\tfor child in interaction_root.get_children():',
  '\t\t\tif child is Area2D:',
  '\t\t\t\tinteractions += 1',
  '\t\t\t\tvar kind := str(child.get_meta("kind", ""))',
  '\t\t\t\tif kind != "" and not kind_text.split(",").has(kind):',
  '\t\t\t\t\tkind_text += ("" if kind_text == "" else ",") + kind',
  '\tprint("GAMEDREAM_SCENE_INTERACTIONS=%d" % interactions)',
  '\tprint("GAMEDREAM_SCENE_INTERACTION_KINDS=%s" % kind_text)',
  '\tprint("GAMEDREAM_SCENE_LIGHTS=%d" % lights)',
  '\tprint("GAMEDREAM_SCENE_ZONES=%d" % zones)',
  '\tprint("GAMEDREAM_SCENE_MARKERS=%d" % markers)',
  '',
  '\tvar town_walls := get_node_or_null("TownWalls")',
  '\tvar cliffs := get_node_or_null("Cliffs")',
  '\tprint("GAMEDREAM_SCENE_WALLS=%d" % (town_walls.get_child_count() if town_walls else 0))',
  '\tprint("GAMEDREAM_SCENE_CLIFFS=%d" % (cliffs.get_child_count() if cliffs else 0))',
  '',
  '\tvar ground := get_node_or_null("Ground") as TileMapLayer',
  '\tvar roads := get_node_or_null("Roads") as TileMapLayer',
  '\tvar props := get_node_or_null("Props")',
  '\tif ground == null or roads == null:',
  '\t\tprint("GAMEDREAM_TILES_MISSING=1")',
  '\telse:',
  '\t\tprint("GAMEDREAM_TILES_GROUND=%d" % ground.get_used_cells().size())',
  '\t\tprint("GAMEDREAM_TILES_ROADS=%d" % roads.get_used_cells().size())',
  '\t\tprint("GAMEDREAM_SCENE_PROPS=%d" % (props.get_child_count() if props else 0))',
  '\t\tprint("GAMEDREAM_TILES_ATLAS=%s" % str(ground.tile_set != null))',
  '',
  '\tvar spawn_node := get_node_or_null("Anchors/Spawn0") as Marker2D',
  '\tif spawn_node:',
  '\t\tprint("GAMEDREAM_SCENE_SPAWN=%d,%d" % [int(spawn_node.position.x), int(spawn_node.position.y)])',
  '',
  '\tvar region := get_node_or_null("Navigation") as NavigationRegion2D',
  '\tif region == null:',
  '\t\tprint("GAMEDREAM_NAV_MISSING=1")',
  '\telse:',
  '\t\tvar map: RID = region.get_navigation_map()',
  '\t\t# 导航地图是异步构建的：先等几帧完成首次同步（否则第一条查询会报 map not synchronized），',
  '\t\t# 再轮询到出生点真的落在网格上，然后才测路径',
  '\t\tfor _i in range(3):',
  '\t\t\tawait get_tree().physics_frame',
  '\t\tNavigationServer2D.map_force_update(map)',
  '\t\t# 等地图完成第一次同步（map_get_iteration_id > 0）再查询，',
  '\t\t# 否则日志里会留下一条"query before first map synchronization"的假报错',
  '\t\tfor _i in range(40):',
  '\t\t\tawait get_tree().physics_frame',
  '\t\t\tNavigationServer2D.map_force_update(map)',
  '\t\t\tif NavigationServer2D.map_get_iteration_id(map) > 0:',
  '\t\t\t\tif NavigationServer2D.map_get_closest_point(map, spawn_node.global_position) != Vector2.ZERO:',
  '\t\t\t\t\tbreak',
  '\t\tvar total := 0',
  '\t\tvar reached := 0',
  '\t\tvar failed: Array[String] = []',
  '\t\tfor child in get_node("Buildings").get_children():',
  '\t\t\tvar entrance := child.get_node_or_null("Entrance") as Marker2D',
  '\t\t\tif entrance == null or spawn_node == null:',
  '\t\t\t\tcontinue',
  '\t\t\ttotal += 1',
  '\t\t\tvar path := NavigationServer2D.map_get_path(map, spawn_node.global_position, entrance.global_position, true)',
  '\t\t\tif path.size() > 0 and path[path.size() - 1].distance_to(entrance.global_position) < 2.0:',
  '\t\t\t\treached += 1',
  '\t\t\telse:',
  '\t\t\t\tfailed.append(String(child.name))',
  '\t\tprint("GAMEDREAM_NAV_TOTAL=%d" % total)',
  '\t\tprint("GAMEDREAM_NAV_REACHED=%d" % reached)',
  '\t\tif failed.size() > 0:',
  '\t\t\tprint("GAMEDREAM_NAV_FAILED=%s" % ",".join(failed))',
  '',
  '\tprint("GAMEDREAM_SCENE_OK=1")',
  '\tget_tree().quit()',
  '',
  '## --headless（CI / 冒烟脚本）或显式 GAMEDREAM_SCENE_CHECK=1 才跑自检。',
  '## 编辑器里 F5 不满足任何一个条件，于是什么都不做。',
  'func _is_headless_check() -> bool:',
  '\tif OS.get_environment("GAMEDREAM_SCENE_CHECK") == "1":',
  '\t\treturn true',
  '\treturn DisplayServer.get_name() == "headless"',
  '',
].join('\n');

/**
 * 对比"导出的实例"和"布局里的建筑"。
 *
 * 两边是独立的数据：布局是求解结果，tscn 是拼出来的文本。中间任何一步算错——
 * 乘错 tileSize、坐标写反、排序丢了某栋——引擎里就是"房子整体偏移"或"少了一栋"，
 * 而这种错不会让任何检查失败。所以按位置 + prefab 对一遍。
 */
export function compareInstances(
  layout: SceneLayout,
  tscn: string,
): { missing: string[]; extra: number } {
  const found = new Set<string>();
  for (const match of tscn.matchAll(
    /\[node name="[^"]+" parent="Buildings" instance=ExtResource\("prefab_([^"]+)"\)\]\nposition = Vector2\((-?[\d.]+), (-?[\d.]+)\)/g,
  )) {
    found.add(`${match[1]}@${Math.round(Number(match[2]))},${Math.round(Number(match[3]))}`);
  }
  const missing = layout.buildings
    .filter((building) => !found.has(
      `${building.prefab}@${building.rect.x * layout.tileSize},${building.rect.y * layout.tileSize}`,
    ))
    .map((building) => `${building.prefab}@${building.rect.x},${building.rect.y}`);
  return { missing, extra: Math.max(0, found.size - layout.buildings.length) };
}

/**
 * 交接检查：把"地编能不能直接接手"拆成几条能判的。
 *
 * 这些和 `scene_check.gd` 的分工要说清：那边验的是**引擎里跑不跑得通**
 * （瓦片数、导航可达、门到得了）；这里验的是**接手后不会踩坑**
 * （漏格、重复瓦片、门被占、名字认不出、验收脚本在编辑器里乱跑）。
 * 两边都过，才算"可以交给地编"。
 */
function handoffReport(input: {
  layout: SceneLayout;
  tscn: string;
  tileSet: string;
  groundCells: number;
  prefabFiles: string[];
  tileSource?: TileSource;
  dropped?: Array<{ terrain: string; reason: string }>;
}): HandoffCheck[] {
  const { layout, tscn, tileSet, groundCells, prefabFiles, tileSource, dropped = [] } = input;
  const checks: HandoffCheck[] = [];
  const total = layout.bounds.width * layout.bounds.height;

  checks.push({
    id: 'tiles-complete',
    label: '瓦片铺满整张地图',
    pass: groundCells === total,
    detail: `${groundCells}/${total} 格`,
  });

  // 同一个坐标写两次在 TileSetAtlasSource 里是重复定义，调色板会多出空瓦片
  const coords = [...tileSet.matchAll(/^(\d+):(\d+)\/0 = \d+$/gm)].map((match) => `${match[1]}:${match[2]}`);
  checks.push({
    id: 'tileset-unique',
    label: 'TileSet 里没有重复瓦片',
    pass: coords.length === new Set(coords).size,
    detail: `${coords.length} 个坐标 / ${new Set(coords).size} 个唯一`,
  });

  // 门开在房子里或墙里，等于这栋房子进不去
  const blocks = [
    ...layout.buildings.map((building) => building.rect),
    ...layout.walls.map((wall) => wall.rect),
    ...layout.cliffs.map((cliff) => cliff.rect),
  ];
  const inside = (rect: { x: number; y: number; w: number; h: number }, at: [number, number]): boolean =>
    at[0] >= rect.x && at[0] < rect.x + rect.w && at[1] >= rect.y && at[1] < rect.y + rect.h;
  const blocked = layout.buildings.filter((building) => blocks.some((rect) => inside(rect, building.entrance)));
  // 素材瓦片是按某个尺寸切出来的；场景格子尺寸不同就得重采样——
  // 96px 的图缩到 16px 只剩一团糊，地编刷完会说"这不是美术，这是噪点"。
  const terrains = tileSource?.terrain ?? {};
  const usedTerrains = Object.keys(terrains);
  const mismatched = usedTerrains.filter((terrain) => {
    const image = terrains[terrain as keyof typeof terrains]?.[0];
    return image ? (image.width !== layout.tileSize || image.height !== layout.tileSize) : false;
  });
  checks.push({
    id: 'tiles-native',
    label: '地形瓦片和格子同尺寸',
    pass: mismatched.length === 0,
    detail: usedTerrains.length === 0
      ? '没有外部瓦片，用调色板色块'
      : mismatched.length === 0
        ? `${usedTerrains.length} 种地形，都是 ${layout.tileSize}px`
        : `${mismatched.join(', ')} 不是 ${layout.tileSize}px`,
  });

  // 素材挑错不会让任何一步失败（图能加载、引擎能跑），但会毁掉整张图：
  // 举例，视觉模型把一张阴影图当成了"石墙"，铺满地图就是一条黑杠。
  checks.push({
    id: 'tiles-usable',
    label: '素材瓦片能看（不是纯黑/纯白/透明）',
    pass: dropped.length === 0,
    detail: dropped.length === 0
      ? '全部合格'
      : `${dropped.map((item) => `${item.terrain} ${item.reason}`).join('；')} — 已退回色块`,
  });

  checks.push({
    id: 'entrances-free',
    label: '每扇门前面都是空地',
    pass: blocked.length === 0,
    detail: blocked.length === 0 ? `${layout.buildings.length} 扇门都空着` : blocked.slice(0, 3).map((item) => item.id).join(', '),
  });

  // building-0 / prop-37 这种名字，接手的人没法按名字批量选
  const anonymous = [...tscn.matchAll(/\[node name="((?:building|prop)-\d+)"/g)].map((match) => match[1]);
  checks.push({
    id: 'names-readable',
    label: '节点名能看出是什么',
    pass: anonymous.length === 0,
    detail: anonymous.length === 0 ? '全部按 prefab / 种类命名' : anonymous.slice(0, 3).join(', '),
  });

  // 引用了没写出来的 prefab，Godot 打开就是一堆坏引用
  const prefabIds = [...new Set(layout.buildings.map((building) => building.prefab))];
  const missing = prefabIds.filter((id) => !prefabFiles.some((file) => file.endsWith(`/${id}.tscn`)));
  checks.push({
    id: 'prefabs-present',
    label: '用到的 prefab 都写出来了',
    pass: missing.length === 0,
    detail: missing.length === 0 ? `${prefabIds.length} 个 prefab` : missing.join(', '),
  });

  checks.push({
    id: 'script-guarded',
    label: '验收脚本不在编辑器里乱跑',
    pass: CHECK_SCRIPT.includes('_is_headless_check'),
    detail: '只在 --headless 下执行',
  });

  // 导出的实例位置必须和布局对得上：这一步防的是"布局对、写出来的场景整体偏了几格"，
  // 那种错在引擎里看得见但查不出，而 tscn 和 layout.json 是两份独立的数据。
  const drift = compareInstances(layout, tscn);
  checks.push({
    id: 'instances-match',
    label: '实例位置和布局一致',
    pass: drift.missing.length === 0,
    detail: drift.missing.length === 0
      ? `${layout.buildings.length} 栋全部对位`
      : drift.missing.slice(0, 3).join(', '),
  });

  const sealed = layout.walls.length > 0 && layout.gates.length === 0;
  checks.push({
    id: 'walls-gated',
    label: '城墙上有门',
    pass: !sealed,
    detail: layout.walls.length === 0 ? '没有城墙' : `${layout.walls.length} 段墙 / ${layout.gates.length} 个门`,
  });

  return checks;
}

/**
 * 交接说明。
 *
 * 这个导出器的产物不是"能玩的成品"，是"地编能直接接手的初稿"：
 * 所以除了文件本身，还得把"哪里能改、改完怎么验、有什么取舍"写在目录里，
 * 否则接手的人只能靠猜——猜错的代价是把已经跑通的导航和碰撞改坏。
 */
function handoffReadme(
  layout: SceneLayout,
  info: {
    tileSize: number;
    prefabs: string[];
    ground: number;
    roads: number;
    props: number;
    flat: boolean;
    resRoot?: string;
    /** prefab 的 Art 是真贴图还是色块占位——交接说明必须说实话 */
    artIsPlaceholder: boolean;
  },
): string {
  const width = layout.bounds.width;
  const height = layout.bounds.height;
  const sceneRes = info.flat && info.resRoot ? `res://${info.resRoot}/scene.tscn` : 'res://scene/scene.tscn';
  const names = info.prefabs.slice().sort().map((id) => `\`${id}\``).join('、') || '（无）';
  return [
    `# ${layout.name} — 地编初稿`,
    '',
    '这是一份**初稿工程**，不是成品：布局、瓦片、碰撞、导航都已经能跑通，',
    '剩下的是刷细节、换美术、调节奏。直接在这个目录里改，不用回到生成器。',
    '',
    '## 先看什么',
    '',
    `- \`scene.tscn\` 主场景（${sceneRes}）。根节点挂的 \`scene_check.gd\` 只是无头验收脚本，`,
    '  编辑器里按 F5 不会做任何事——它只在 `--headless` 或设了 `GAMEDREAM_SCENE_CHECK=1` 时运行。',
    '- `layout.json`：生成时的布局数据（建筑、道路、道具、锚点坐标）。',
    '- `tilemap.json`：逐格地形，和引擎里的 `TileMapLayer.tile_map_data` 是同一份。',
    '',
    '## 尺寸',
    '',
    `- 格子 ${info.tileSize}×${info.tileSize} px，地图 ${width}×${height} 格 = ${width * info.tileSize}×${height * info.tileSize} px`,
    `- 两层 TileMapLayer：Ground（${info.ground} 格）/ Roads（${info.roads} 格），图集 \`tiles.png\`，TileSet \`tiles.tres\``,
    `- 建筑 ${layout.buildings.length} 栋（prefab：${names}），道具 ${info.props} 件，城门 ${layout.gates.length}，城墙 ${layout.walls.length}，崖壁 ${layout.cliffs.length}`,
    '',
    '## 能改的地方',
    '',
    '- **换地形**：刷完 Ground / Roads 之后，同层的 `Walls` / `TownWalls` / `Cliffs` 里的',
    '  RectangleShape2D 要跟着改——碰撞是导出时算好的矩形，不会随瓦片自动更新。',
    '- **换房子**：`prefabs/<id>.tscn` 是建筑本体，改 prefab 一次全图同类都变；',
    '  只想改某一栋就右键 → 独立化（Make Local）。',
    ...(info.artIsPlaceholder
      ? [
          '- **换美术**：`Art` 现在是 Polygon2D 色块，**占位用的，不是成品贴图**。',
          '  给它设 `texture`（会按 polygon 拉伸），或把 `Art` 换成 Sprite2D 再贴图；',
          '  footprint（位置、尺寸）和碰撞都在父级，不用重摆。',
        ]
      : [
          '- **换美术**：prefab 里的 `Art` 是 Sprite2D，替换 texture 即可；',
          '  footprint（位置、尺寸）和碰撞在父级，不用重摆。',
        ]),    `- **加道具**：\`Props\` 下每件一个 Sprite2D，贴图来自 \`props.png\` 图集，按种类命名便于批量选。`,
    '- **导航**：`Navigation` 区域已经烘焙好；改完地面或墙之后要重新 Bake NavigationPolygon。',
    '',
    '## 命名约定',
    '',
    '- 建筑实例：`<prefab>-<序号>`（如 `smithy-0`、`house-small-2`）',
    '- 道具：`<种类>-<序号>`（如 `tree-0`、`crate-2`）',
    '- 城门：`gate-<n>`（Marker2D）；出生点：`Anchors/Spawn0`；每栋房子门前的落点：`<实例>/Entrance`',
    '',
    '## 改完怎么验',
    '',
    '```',
    '# 1) 先导入资源，否则贴图还没进 .godot/imported，场景会报 No loader found',
    'godot --headless --path <工程根> --import',
    '# 2) 再跑场景，读标记',
    `godot --headless --path <工程根> ${sceneRes}`,
    '```',
    '',
    '看到 `GAMEDREAM_SCENE_OK=1`，且 `GAMEDREAM_NAV_REACHED` 等于 `GAMEDREAM_NAV_TOTAL`，',
    '就算走通：出生点到每栋房子的门都有路。这两条是我们对"布局合理、能走通"的定义。',
    '',
    '## 已知取舍',
    '',
    '- 道具是 Sprite2D 不是瓦片：能 y_sort、能单独调，但不会被 TileMap 的填充工具带上。',
    '- 道路独立成层，别把路面刷进 Ground——两层叠放顺序会变。',
    '- 建筑按底边对齐格底、向上溢出（billboard），视觉上会盖住上面一格，是刻意的。',
    '',
  ].join('\n');
}

/**
 * 导出成可直接用 Godot 4.4 打开的项目：
 * - 地面是两张 TileMapLayer（地形 / 道路），可在编辑器里逐格刷改
 * - 建筑是 `prefabs/*.tscn` 的实例，改 prefab 一次全图生效
 * - 导航与边界墙照旧
 */
export function exportGodotScene(
  layout: SceneLayout,
  outDir: string,
  options: GodotExportOptions = {},
): GodotExportResult {
  const flat = options.flat ?? false;
  const sceneDir = flat ? outDir : join(outDir, 'scene');
  const prefabDir = join(outDir, 'prefabs');
  mkdirSync(sceneDir, { recursive: true });
  mkdirSync(prefabDir, { recursive: true });

  const size = layout.tileSize;
  const bounds = layout.bounds;
  // res:// 前缀：独立工程是 res://scene/...，嵌进项目是 res://game/scenes/<id>/...
  const resRoot = (options.resRoot ?? 'scene').replace(/^\/+|\/+$/g, '');
  // 独立工程：scene/ 与 prefabs/ 并排；嵌进项目：全部收在 resRoot 下（平铺）。
  // 两个前缀必须分开算，否则 prefab 会被指到 res://scene/prefabs 去——它不在那儿。
  const scenePrefix = flat ? `res://${resRoot}/` : 'res://scene/';
  const prefabPrefix = flat ? `res://${resRoot}/prefabs/` : 'res://prefabs/';
  const res = (file: string) => `${scenePrefix}${file}`;
  const writeProject = options.writeProject ?? true;

  writeFileSync(join(sceneDir, 'layout.json'), `${JSON.stringify(layout, null, 2)}\n`, 'utf8');

  // 1. 瓦片：atlas + TileSet 资源
  // 素材瓦片：有就整张替换（地表立刻从色块变成真美术），没有的继续程序生成
  const tileSource = loadTileSource(options.artDir, layout.kitId, layout.terrain);
  const atlas = renderTileAtlas(layout, tileSource);
  writeFileSync(join(sceneDir, 'tiles.png'), atlas.png);
  const tileSetText = tileSetResource(layout, atlas, res('tiles.png'));
  writeFileSync(join(sceneDir, 'tiles.tres'), tileSetText, 'utf8');
  const layers = buildTileLayers(layout, atlas);

  // 道具：单独的 2×2 图集 + Sprite2D。1 格瓦片装不下 96px 的素材（缩到 32 只剩 13px 宽）。
  const propAtlas = renderPropAtlas(layout, tileSource);
  const propKindsUsed = [...new Set(layout.props.map((prop) => prop.type))].sort();
  const usesProps = layout.props.length > 0;
  if (usesProps) writeFileSync(join(sceneDir, 'props.png'), propAtlas.png);

  // 2. 建筑贴图：约定 <artDir>/<kitId>/<prefab>.png
  const artDir = options.artDir ? join(options.artDir, layout.kitId) : undefined;
  const artTextures = new Map<string, PrefabArt>();
  if (artDir && existsSync(artDir)) {
    const artOutDir = join(sceneDir, 'art');
    mkdirSync(artOutDir, { recursive: true });
    for (const prefab of new Set(layout.buildings.map((building) => building.prefab))) {
      const source = join(artDir, `${prefab}.png`);
      if (!existsSync(source)) continue;
      const png = pngSize(source);
      if (!png) continue;
      copyFileSync(source, join(artOutDir, `${prefab}.png`));
      artTextures.set(prefab, { res: res(`art/${prefab}.png`), width: png.width, height: png.height });
    }
  }

  // 3. prefab：每种 kit 建筑一个，场景里只放实例。
  //    prefab 上挂什么节点来自 kit（门口一盏灯、一块交互区），不是写死在导出器里。
  const kit = options.kit ?? findBuiltinKit(layout.kitId);
  const kitNodes = new Map((kit?.prefabs ?? []).map((prefab) => [prefab.id, prefab.nodes ?? []]));

  // 灯光贴图：只要有一个用到的 prefab 挂了灯就写一张，prefab 与场景共用同一张
  const usedPrefabs = new Set(layout.buildings.map((building) => building.prefab));
  const usesLights = [...usedPrefabs].some((id) => (kitNodes.get(id) ?? []).some((node) => node.type === 'light'));
  let lightTexture: string | undefined;
  if (usesLights) {
    writeFileSync(join(sceneDir, 'light.png'), renderLightTexture());
    lightTexture = res('light.png');
  }

  const prefabSpecs = new Map<string, PrefabSpec>();
  for (const building of layout.buildings) {
    if (prefabSpecs.has(building.prefab)) continue;
    prefabSpecs.set(building.prefab, {
      id: building.prefab,
      color: building.color,
      roof: building.roof,
      art: artTextures.get(building.prefab),
      nodes: kitNodes.get(building.prefab) ?? [],
      lightTexture,
    });
  }
  const prefabFiles: string[] = [];
  for (const spec of prefabSpecs.values()) {
    writeFileSync(join(prefabDir, `${spec.id}.tscn`), prefabScene(spec, size), 'utf8');
    prefabFiles.push(`prefabs/${spec.id}.tscn`);
  }

  // 4. 碰撞形状：尺寸相同的建筑共用一个
  const shapes: Array<{ id: string; w: number; h: number }> = [];
  const shapeIdFor = (w: number, h: number): string => {
    const existing = shapes.find((entry) => entry.w === w && entry.h === h);
    if (existing) return existing.id;
    const entry = { id: `shape_${shapes.length}`, w, h };
    shapes.push(entry);
    return entry.id;
  };
  const buildingShapeIds = layout.buildings.map((building) =>
    shapeIdFor(building.rect.w * size, building.rect.h * size));
  const boundary: Array<{ name: string; x: number; y: number; w: number; h: number }> = [
    { name: 'top', x: 0, y: -size / 2, w: bounds.width * size, h: size },
    { name: 'bottom', x: 0, y: bounds.height * size - size / 2, w: bounds.width * size, h: size },
    { name: 'left', x: -size / 2, y: 0, w: size, h: bounds.height * size },
    { name: 'right', x: bounds.width * size - size / 2, y: 0, w: size, h: bounds.height * size },
  ];
  const wallShapeIds = boundary.map((wall) => shapeIdFor(wall.w, wall.h));

  // 城墙与崖壁是"真的挡路"：导出的碰撞体必须和导航网格一致，
  // 不然玩家在城里走会和看不见的墙打架（或直接穿墙）。
  const townWallShapeIds = layout.walls.map((segment) =>
    shapeIdFor(segment.rect.w * size, segment.rect.h * size));
  const cliffShapeIds = layout.cliffs.map((cliff) =>
    shapeIdFor(cliff.rect.w * size, cliff.rect.h * size));

  // 交互区形状也走同一个池子：同半径的区共用一个 RectangleShape2D
  const zoneShapeIds = layout.interactions.map((item) =>
    shapeIdFor(item.radius * 2 * size, item.radius * 2 * size));

  const navMesh = buildNavMesh(layout);
  const navResource = navMesh.polygons.length > 0
    ? [
      '[sub_resource type="NavigationPolygon" id="nav_mesh"]',
      `vertices = PackedVector2Array(${navMesh.vertices.map(([x, y]) => `${x}, ${y}`).join(', ')})`,
      `polygons = [${navMesh.polygons.map((polygon) => `PackedInt32Array(${polygon.join(', ')})`).join(', ')}]`,
    ].join('\n')
    : null;

  // 5. 场景文件
  const extResources = [
    `[ext_resource type="Script" path="${res('scene_check.gd')}" id="1_script"]`,
    `[ext_resource type="TileSet" path="${res('tiles.tres')}" id="2_tileset"]`,
    // 道具图集：一张 2×2 格大小的横排图，每个道具用 AtlasTexture 取一格
    ...(usesProps ? [`[ext_resource type="Texture2D" path="${res('props.png')}" id="3_props"]`] : []),
    ...[...prefabSpecs.keys()].map(
      (id) => `[ext_resource type="PackedScene" path="${prefabPrefix}${id}.tscn" id="prefab_${id}"]`,
    ),
  ];
  const subResources = shapes.map(
    (shape) => `[sub_resource type="RectangleShape2D" id="${shape.id}"]\nsize = Vector2(${shape.w}, ${shape.h})`,
  );
  // 每种用到的道具一个 AtlasTexture：region 指向 props.png 里那一格
  for (const kind of usesProps ? propKindsUsed : []) {
    // 一个 sub_resource 必须是一个数组元素：load_steps 数的是资源个数，
    // 拆成三行 push 会让它多数两个，Godot 打开时报 Unexpected end of file。
    subResources.push([
      `[sub_resource type="AtlasTexture" id="prop_${kind}"]`,
      'atlas = ExtResource("3_props")',
      `region = Rect2(${propAtlas.start[kind] * propAtlas.cell}, 0, ${propAtlas.cell}, ${propAtlas.cell})`,
    ].join('\n'));
  }
  if (navResource) subResources.push(navResource);

  const lines: string[] = [];
  lines.push(`[gd_scene load_steps=${extResources.length + subResources.length + 1} format=3]`);
  lines.push('');
  lines.push(...extResources);
  lines.push('');
  if (subResources.length > 0) {
    lines.push(...subResources);
    lines.push('');
  }

  lines.push('[node name="Scene" type="Node2D"]');
  lines.push('script = ExtResource("1_script")');
  lines.push('');

  // 地面：地形一层，道路一层。两层分开，改路面时不用碰地形
  lines.push('[node name="Ground" type="TileMapLayer" parent="."]');
  lines.push(`tile_map_data = ${encodeTileMapData(layers.ground)}`);
  lines.push('tile_set = ExtResource("2_tileset")');
  lines.push('');
  lines.push('[node name="Roads" type="TileMapLayer" parent="."]');
  lines.push(`tile_map_data = ${encodeTileMapData(layers.roads)}`);

  lines.push('tile_set = ExtResource("2_tileset")');
  lines.push('');
  // 道具：Props 节点下每件一个 Sprite2D，开 y_sort（树要能挡住它后面/前面的东西）
  if (usesProps) {
    lines.push('[node name="Props" type="Node2D" parent="."]');
    lines.push('y_sort_enabled = true');
    lines.push('');
  }

  if (navResource) {
    lines.push('[node name="Navigation" type="NavigationRegion2D" parent="."]');
    lines.push('navigation_polygon = SubResource("nav_mesh")');
    lines.push('');
  }
  lines.push('[node name="Walls" type="StaticBody2D" parent="."]');
  lines.push('');
  // 没有城墙/崖壁的场景不生成空节点：空 StaticBody2D 会让"这套工程有几个碰撞体"
  // 这类自检指标失真
  if (layout.walls.length > 0) {
    lines.push('[node name="TownWalls" type="StaticBody2D" parent="."]');
    lines.push('');
  }
  if (layout.cliffs.length > 0) {
    lines.push('[node name="Cliffs" type="StaticBody2D" parent="."]');
    lines.push('');
  }
  if (layout.gates.length > 0) {
    lines.push('[node name="Gates" type="Node2D" parent="."]');
    lines.push('');
  }
  if (layout.interactions.length > 0) {
    lines.push('[node name="Interactions" type="Node2D" parent="."]');
    lines.push('');
  }
  // 道具实例：底边对齐格底、水平居中；2×2 的图自然向上溢出
  if (usesProps) {
    // 节点名带种类（tree-3 / crate-7）：地编在"大纲"里要能一眼挑出所有树，
    // 只叫 prop-0..96 等于九十七个无名方块，想批量调都没法选。
    const perType = new Map<string, number>();
    layout.props.forEach((prop) => {
      const [x, y] = prop.at;
      const centreX = x * size + size / 2;
      const bottomY = (y + 1) * size;
      const ordinal = perType.get(prop.type) ?? 0;
      perType.set(prop.type, ordinal + 1);
      lines.push(`[node name="${prop.type}-${ordinal}" type="Sprite2D" parent="Props"]`);
      lines.push(`position = Vector2(${centreX - propAtlas.cell / 2}, ${bottomY - propAtlas.cell})`);
      lines.push('centered = false');
      lines.push(`texture = SubResource("prop_${prop.type}")`);
      lines.push('');
    });
  }

  lines.push('[node name="Buildings" type="Node2D" parent="."]');
  lines.push('');
  lines.push('[node name="Anchors" type="Node2D" parent="."]');
  lines.push('');

  boundary.forEach((wall, index) => {
    lines.push(`[node name="${wall.name}" type="CollisionShape2D" parent="Walls"]`);
    lines.push(`position = Vector2(${wall.x + wall.w / 2}, ${wall.y + wall.h / 2})`);
    lines.push(`shape = SubResource("${wallShapeIds[index]}")`);
    lines.push('');
  });

  layout.walls.forEach((segment, index) => {
    const rect = segment.rect;
    lines.push(`[node name="${segment.id}" type="CollisionShape2D" parent="TownWalls"]`);
    lines.push(`position = Vector2(${rect.x * size + (rect.w * size) / 2}, ${rect.y * size + (rect.h * size) / 2})`);
    lines.push(`shape = SubResource("${townWallShapeIds[index]}")`);
    lines.push('');
  });

  layout.cliffs.forEach((cliff, index) => {
    const rect = cliff.rect;
    lines.push(`[node name="${cliff.id}" type="CollisionShape2D" parent="Cliffs"]`);
    lines.push(`position = Vector2(${rect.x * size + (rect.w * size) / 2}, ${rect.y * size + (rect.h * size) / 2})`);
    lines.push(`shape = SubResource("${cliffShapeIds[index]}")`);
    lines.push('');
  });

  // 交互点：Area2D + 元数据。游戏不认节点名，认 metadata/kind —— 名字只是给人看的
  layout.interactions.forEach((item, index) => {
    const px = item.at[0] * size + size / 2;
    const py = item.at[1] * size + size / 2;
    lines.push(`[node name="${item.id}" type="Area2D" parent="Interactions"]`);
    lines.push(`position = Vector2(${px}, ${py})`);
    lines.push('monitoring = true');
    lines.push(`metadata/kind = "${item.kind}"`);
    lines.push(`metadata/building = "${item.building}"`);
    lines.push('');
    lines.push(`[node name="Shape" type="CollisionShape2D" parent="Interactions/${item.id}"]`);
    lines.push(`shape = SubResource("${zoneShapeIds[index]}")`);
    lines.push('');
  });

  // 城门：留成 Marker2D 而不是实体——门是"可以过去的地方"，判断交给导航
  layout.gates.forEach((gate) => {
    lines.push(`[node name="${gate.id}" type="Marker2D" parent="Gates"]`);
    lines.push(`position = Vector2(${gate.at[0] * size + size / 2}, ${gate.at[1] * size + size / 2})`);
    lines.push('');
  });

  // 按底边排序，靠下的盖住靠上的（billboard 溢出时尤其重要）
  const drawOrder = [...layout.buildings].sort((a, b) => (a.rect.y + a.rect.h) - (b.rect.y + b.rect.h));
  // 实例名带 prefab 类型（smithy-0 / house-small-2）：地编接手的第一个动作往往是
  // "把这排房子换成另一种"，名字里没有类型就只能一个个点开看。
  const perPrefab = new Map<string, number>();
  drawOrder.forEach((building) => {
    const index = layout.buildings.indexOf(building);
    const px = building.rect.x * size;
    const py = building.rect.y * size;
    const spec = prefabSpecs.get(building.prefab) as PrefabSpec;
    const ordinal = perPrefab.get(building.prefab) ?? 0;
    perPrefab.set(building.prefab, ordinal + 1);
    lines.push(...instanceNodes(
      {
        name: `${building.prefab}-${ordinal}`,
        prefabId: building.prefab,
        x: px,
        y: py,
        w: building.rect.w * size,
        h: building.rect.h * size,
        entrance: [
          building.entrance[0] * size - px + size / 2,
          building.entrance[1] * size - py + size / 2,
        ],
        shapeId: buildingShapeIds[index],
        billboard: options.artStyle === 'billboard',
        // 高台上的房子要压住低处的房子，否则叠放顺序只看底边，会盖错。
        // 楼层不进 z_index：那会让"下面的高楼"盖住"上面的矮楼"，billboard 会穿帮
        zIndex: building.elevation * 10,
        floors: building.floors,
      },
      spec,
    ));
  });

  const anchorNames: Record<string, string> = { spawn: 'Spawn', exit: 'Exit', poi: 'Poi' };
  layout.anchors.forEach((anchor, index) => {
    lines.push(`[node name="${anchorNames[anchor.kind] ?? 'Anchor'}${index}" type="Marker2D" parent="Anchors"]`);
    lines.push(`position = Vector2(${anchor.at[0] * size + size / 2}, ${anchor.at[1] * size + size / 2})`);
    lines.push('');
  });

  writeFileSync(join(sceneDir, 'scene.tscn'), lines.join('\n'), 'utf8');

  // 同一份格子也给页面读：场景页与引擎看的是同一组 tile，而不是两套渲染。
  // 嵌进已有工程（flat）时也要写——那才是游戏真正会用到的场景；以前只在独立工程里写，
  // 结果"项目内的场景"在页面上没有格子可画。
  writeFileSync(
    join(sceneDir, 'tilemap.json'),
    `${JSON.stringify({
      schema: 1,
      tileSize: atlas.tileSize,
      atlas: 'tiles.png',
      totalTiles: atlas.total,
      start: atlas.start,
      variants: atlas.variants,
      layers: [
        { name: 'Ground', cells: layers.ground },
        { name: 'Roads', cells: layers.roads },
      ],
      counts: layers.counts,
    })}\n`,
    'utf8',
  );
  // 嵌入已有工程时（flat）绝不写 project.godot：它属于工程根，不属于某个场景目录。
  // 以前这里真往 `game/scenes/<id>/project.godot` 写过——空项目下才暴露。
  if (writeProject && !flat) writeFileSync(
    join(outDir, 'project.godot'),
    [
      'config_version=5',
      '',
      '[application]',
      `config/name="${layout.name}"`,
      'run/main_scene="res://scene/scene.tscn"',
      'config/features=PackedStringArray("4.4", "GL Compatibility")',
      '',
      '[rendering]',
      'renderer/rendering_method="gl_compatibility"',
      'renderer/rendering_method.mobile="gl_compatibility"',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(join(sceneDir, 'scene_check.gd'), CHECK_SCRIPT, 'utf8');
  writeFileSync(
    join(sceneDir, 'README.md'),
    handoffReadme(layout, {
      tileSize: size,
      prefabs: [...prefabSpecs.keys()],
      // 用真实的格子数，不是按地形分类的计数（后者含道路覆盖，和 TileMapLayer 里
      // 能数出来的格数对不上，接手的人一验就发现说明是错的）
      ground: layers.ground.length,
      roads: layers.roads.length,
      props: layout.props.length,
      flat,
      resRoot: options.resRoot,
      artIsPlaceholder: artTextures.size === 0,
    }),
    'utf8',
  );

  const handoff = handoffReport({
    layout,
    tscn: lines.join('\n'),
    tileSet: tileSetText,
    groundCells: layers.ground.length,
    prefabFiles,
    tileSource,
    dropped: droppedTiles(tileSource ?? {}),
  });

  return {
    dir: outDir,
    handoff,
    files: [
      ...(writeProject && !flat ? ['project.godot'] : []),
      `${flat ? '' : 'scene/'}scene.tscn`,
      `${flat ? '' : 'scene/'}tiles.png`,
      `${flat ? '' : 'scene/'}tiles.tres`,
      `${flat ? '' : 'scene/'}scene_check.gd`,
      `${flat ? '' : 'scene/'}README.md`,
      `${flat ? '' : 'scene/'}layout.json`,
      `${flat ? '' : 'scene/'}tilemap.json`,
      ...prefabFiles,
      ...[...artTextures.keys()].map((id) => `${flat ? '' : 'scene/'}art/${id}.png`),
      ...(lightTexture ? [`${flat ? '' : 'scene/'}light.png`] : []),
      ...(usesProps ? [`${flat ? '' : 'scene/'}props.png`] : []),
    ],
    summary: {
      buildings: layout.buildings.length,
      prefabs: prefabSpecs.size,
      collisions: shapes.length,
      anchors: layout.anchors.length,
      ground: `${bounds.width}x${bounds.height}`,
      textures: artTextures.size,
      walls: layout.walls.length,
      gates: layout.gates.length,
      cliffs: layout.cliffs.length,
      ramps: layout.ramps.length,
      terraces: layout.terraces.length,
      coastSide: layout.coastSide,
      interactions: layout.interactions.length,
      interactionKinds: [...new Set(layout.interactions.map((item) => item.kind))].sort(),
      prefabNodes: {
        lights: layout.buildings.reduce((sum, building) => sum + (kitNodeCount(kitNodes, building.prefab, 'light')), 0),
        zones: layout.buildings.reduce((sum, building) => sum + (kitNodeCount(kitNodes, building.prefab, 'area')), 0),
        markers: layout.buildings.reduce((sum, building) => sum + (kitNodeCount(kitNodes, building.prefab, 'marker')), 0),
      },
      floors: {
        mean: layout.buildings.length === 0
          ? 0
          : Number((layout.buildings.reduce((sum, b) => sum + b.floors, 0) / layout.buildings.length).toFixed(2)),
        max: layout.buildings.reduce((max, b) => Math.max(max, b.floors), 0),
      },
      tiles: {
        art: describeTileSource(tileSource),
        cells: layers.ground.length,
        roadCells: layers.roads.length,
        propCells: layout.props.length,
        byTerrain: layers.counts,
      },
      tileAtlas: `${atlas.total} tiles @ ${atlas.tileSize}px`,
      navPolygons: navMesh.polygons.length,
      navVertices: navMesh.vertices.length,
    },
  };
}
