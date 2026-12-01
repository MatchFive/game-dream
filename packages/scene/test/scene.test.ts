import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendTrace,
  parseSceneSpec,
  parseKit,
  villageEuroKit,
  sectArenaKit,
  builtinKits,
  defaultKitForKind,
  findBuiltinKit,
  kitSchema,
  pickKitForPrompt,
  writeKitArtwork,
  buildScene,
  buildSceneWithTrace,
  compareInstances,
  exportGodotScene,
  hashLayout,
  loadKit,
  renderSceneSvg,
  validateScene,
  type SceneLayout,
} from '../src/index.js';
import { buildTileLayers, renderTileAtlas } from '../src/export/tiles.js';

const kitPath = fileURLToPath(new URL('../kits/village-euro.json', import.meta.url));
const kit = loadKit(kitPath);

const baseSpec = {
  id: 'riverbend',
  name: '河湾村',
  kind: 'village' as const,
  kitId: kit.id,
  seed: 20261128,
  tileSize: 32,
  bounds: { width: 96, height: 80 },
  required: ['tavern', 'chapel', 'smithy'],
  decor: 0.5,
  water: 'river' as const,
};

describe('scene solver', () => {
  it('produces a layout that passes every gate', () => {
    const { layout, validation } = buildSceneWithTrace(baseSpec, kit);
    expect(validation.issues).toEqual([]);
    expect(validation.pass).toBe(true);
    expect(layout.buildings.length).toBeGreaterThanOrEqual(3);
    expect(validation.metrics.entranceCoverage).toBe(1);
  });

  it('places every required prefab', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const placed = new Set(layout.buildings.map((building) => building.prefab));
    for (const required of baseSpec.required) expect(placed.has(required)).toBe(true);
  });

  it('is deterministic for a seed and different across seeds', () => {
    const a = buildSceneWithTrace(baseSpec, kit);
    const b = buildSceneWithTrace(baseSpec, kit);
    expect(hashLayout(a.layout)).toBe(hashLayout(b.layout));

    const other = buildSceneWithTrace({ ...baseSpec, seed: baseSpec.seed + 1 }, kit);
    expect(hashLayout(other.layout)).not.toBe(hashLayout(a.layout));
  });

  it('keeps entrances walkable across water variants', () => {
    for (const water of ['none', 'pond', 'river'] as const) {
      const { validation } = buildSceneWithTrace({ ...baseSpec, water }, kit);
      expect(validation.issues.filter((issue) => issue.code === 'unreachable')).toEqual([]);
      expect(validation.issues.filter((issue) => issue.code === 'blocked-entrance')).toEqual([]);
    }
  });

  it('scales down to a small camp without collapsing', () => {
    const { layout, validation } = buildSceneWithTrace(
      { ...baseSpec, kind: 'camp', bounds: { width: 40, height: 36 }, required: ['smithy'], decor: 0.3 },
      kit,
    );
    expect(layout.buildings.length).toBeGreaterThan(0);
    expect(validation.issues.filter((issue) => issue.code === 'out-of-bounds')).toEqual([]);
    expect(validation.issues.filter((issue) => issue.code === 'overlap')).toEqual([]);
  });

  it('renders an svg that contains the buildings and anchors', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const svg = renderSceneSvg(layout);
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain(`viewBox="0 0 ${layout.bounds.width * 12} ${layout.bounds.height * 12}"`);
    expect((svg.match(/<rect/g) ?? []).length).toBeGreaterThan(layout.buildings.length);
    expect(svg).toContain('stroke-width="2"'); // 锚点圈
  });
});

describe('validation', () => {
  const walkAll = () => true;
  const reachAll = new Set<string>();
  const alwaysReachable = { has: () => true } as unknown as Set<string>;

  it('flags overlapping buildings', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const broken: SceneLayout = structuredClone(layout);
    broken.buildings[1].rect = { ...broken.buildings[0].rect };
    const report = validateScene(broken, { ...baseSpec, required: [] } as never, walkAll, alwaysReachable);
    expect(report.pass).toBe(false);
    expect(report.issues.map((issue) => issue.code)).toContain('overlap');
  });

  it('flags buildings pushed outside the map', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const broken: SceneLayout = structuredClone(layout);
    broken.buildings[0].rect = { x: layout.bounds.width + 4, y: 2, w: 5, h: 5 };
    const report = validateScene(broken, { ...baseSpec, required: [] } as never, walkAll, alwaysReachable);
    expect(report.issues.map((issue) => issue.code)).toContain('out-of-bounds');
  });

  it('flags entrances that cannot be reached', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const report = validateScene(layout, { ...baseSpec, required: [] } as never, walkAll, new Set());
    expect(report.metrics.entranceCoverage).toBe(0);
    expect(report.issues.map((issue) => issue.code)).toContain('unreachable');
  });
});

describe('trace dataset', () => {
  it('records inputs, steps, metrics and a stable output hash', () => {
    const { layout, trace } = buildSceneWithTrace(baseSpec, kit);
    expect(trace.schema).toBe(1);
    expect(trace.spec.id).toBe('riverbend');
    expect(trace.kit.id).toBe(kit.id);
    expect(trace.kit.hash).toHaveLength(16);
    expect(trace.steps.map((step) => step.phase)).toEqual(['plan', 'layout', 'validate']);
    expect(trace.validation.pass).toBe(true);
    expect(trace.output.layoutHash).toBe(hashLayout(layout));
    expect(trace.output.buildings).toBe(layout.buildings.length);
  });

  it('appends one json line per attempt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamedream traces '));
    const file = join(dir, 'scenes.jsonl');
    appendTrace(file, buildSceneWithTrace(baseSpec, kit).trace);
    appendTrace(file, buildSceneWithTrace({ ...baseSpec, seed: 7 }, kit).trace);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]);
    expect(first.schema).toBe(1);
    expect(first.validation.metrics.buildings).toBeGreaterThan(0);
  });

  it('marks agent-originated traces differently from solver ones', () => {
    const { trace } = buildSceneWithTrace(baseSpec, kit, { origin: 'agent' });
    expect(trace.origin).toBe('agent');
  });
});

describe('godot export', () => {
  it('writes tilemap.json so the page and the engine read the same grid', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream tilemap json '));
    exportGodotScene(layout, dir);

    const raw = JSON.parse(readFileSync(join(dir, 'scene/tilemap.json'), 'utf8')) as {
      schema: number;
      tileSize: number;
      atlas: string;
      layers: Array<{ name: string; cells: Array<{ x: number; y: number; atlas: number }> }>;
      counts: Record<string, number>;
    };
    expect(raw.schema).toBe(1);
    expect(raw.atlas).toBe('tiles.png');
    expect(raw.tileSize).toBeGreaterThan(0);
    // 场景页和引擎用的是同一组格子：地面层铺满 bounds，道路层是子集
    const ground = raw.layers.find((layer) => layer.name === 'Ground');
    const roads = raw.layers.find((layer) => layer.name === 'Roads');
    expect(ground?.cells.length).toBe(layout.bounds.width * layout.bounds.height);
    expect(roads?.cells.length ?? 0).toBeGreaterThan(0);
    expect(Object.keys(raw.counts).length).toBeGreaterThan(0);

    // .tscn 里的 tile_map_data 与 JSON 的格子数必须一致，否则两边会显示不同的场景
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');
    const blobs = [...tscn.matchAll(/tile_map_data = PackedByteArray\(([^)]*)\)/g)];
    expect(blobs).toHaveLength(2);
    const cellsIn = (blob: string): number =>
      (blob.split(',').filter((part) => part.trim().length > 0).length - 2) / 12;
    expect(cellsIn(blobs[0]![1]!)).toBe(ground!.cells.length);
    expect(cellsIn(blobs[1]![1]!)).toBe(roads!.cells.length);
  });

  it('still writes tilemap.json when the scene lands inside a game project', () => {
    // flat 模式是"嵌进已有工程"，也就是游戏真正会加载的那种场景。
    // 以前这个分支不写 tilemap.json，于是项目内的场景在场景页上没有格子可画。
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream tilemap flat '));
    exportGodotScene(layout, dir, { flat: true });

    expect(existsSync(join(dir, 'tilemap.json'))).toBe(true);
    expect(existsSync(join(dir, 'scene.tscn'))).toBe(true);
    const raw = JSON.parse(readFileSync(join(dir, 'tilemap.json'), 'utf8')) as {
      layers: Array<{ name: string; cells: unknown[] }>;
    };
    expect(raw.layers[0]!.cells.length).toBe(layout.bounds.width * layout.bounds.height);
  });

  // 交接质量：产物要能直接交到地编手里，而不是一个"跑得通但没法改"的黑盒
  it('ships a README that tells the level designer what to touch', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream handoff readme '));
    exportGodotScene(layout, dir, { flat: true });

    const readme = readFileSync(join(dir, 'README.md'), 'utf8');
    expect(readme).toContain('地编初稿');
    // 尺寸是接手的人第一件要知道的事（刷错 tileSize 等于全图错位）
    expect(readme).toContain(`${layout.bounds.width}×${layout.bounds.height} 格`);
    // 换 prefab / 换贴图 / 改碰撞后要重烘导航——这三条最容易改坏
    expect(readme).toContain('prefabs/');
    expect(readme).toContain('RectangleShape2D');
    expect(readme).toContain('Bake');
    // 没有美术时 Art 是 Polygon2D 色块：说明里必须承认这点，
    // 否则接手的人按"替换 texture 即可"去操作，会发现根本没有 texture 可换
    expect(readme).toContain('Polygon2D');
    expect(readme).toContain('占位用的');
    // 验收方式必须写进去，否则"能走通"只是我们自己的口头承诺
    expect(readme).toContain('GAMEDREAM_SCENE_OK=1');
    expect(readme).toContain('--import');
  });

  it('keeps the acceptance script out of the editor', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream handoff check guard '));
    exportGodotScene(layout, dir, { flat: true });

    const script = readFileSync(join(dir, 'scene_check.gd'), 'utf8');
    // 地编按 F5 时脚本必须什么都不做：以前会打印标记 + quit()，等于把人手里的场景关掉
    expect(script).toContain('_is_headless_check')
    expect(script).toMatch(/if not _is_headless_check\(\):\n\t\treturn/);
    // 无头跑的时候依然要跑：quit 还在，只是被守卫包住
    expect(script).toContain('get_tree().quit()');
  });

  it('registers each atlas tile exactly once in the tileset', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream handoff tileset '));
    exportGodotScene(layout, dir, { flat: true });

    const tres = readFileSync(join(dir, 'tiles.tres'), 'utf8');
    const coords = [...tres.matchAll(/^(\d+):(\d+)\/0 = \d+$/gm)].map((match) => `${match[1]}:${match[2]}`);
    // 重复坐标在 TileSetAtlasSource 里是重复定义：调色板会多出叠在一起的空瓦片
    expect(coords.length).toBe(new Set(coords).size);
    expect(coords.length).toBeGreaterThan(0);
  });

  it('names instances and props by what they are', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream handoff names '));
    exportGodotScene(layout, dir, { flat: true });
    const tscn = readFileSync(join(dir, 'scene.tscn'), 'utf8');

    // 建筑：<prefab>-<n>；道具：<种类>-<n>。别再有 building-0 / prop-37 这种无名编号
    expect(tscn).not.toMatch(/\[node name="building-\d+"/);
    expect(tscn).not.toMatch(/\[node name="prop-\d+"/);
    for (const building of layout.buildings.slice(0, 5)) {
      expect(tscn).toContain(`[node name="${building.prefab}-`);
    }
    for (const prop of layout.props.slice(0, 5)) {
      expect(tscn).toContain(`[node name="${prop.type}-`);
    }
  });

  it('instances prefabs instead of baking every building into the scene', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream godot scene '));
    const result = exportGodotScene(layout, dir);

    for (const file of result.files) {
      expect(existsSync(join(dir, file))).toBe(true);
    }

    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');
    // header 的 load_steps 必须等于 ext + sub + 1，否则 Godot 会报 Unexpected end of file
    const loadSteps = Number((tscn.match(/load_steps=(\d+)/) ?? [])[1]);
    const ext = (tscn.match(/^\[ext_resource/gm) ?? []).length;
    const sub = (tscn.match(/^\[sub_resource/gm) ?? []).length;
    expect(loadSteps).toBe(ext + sub + 1);

    // 建筑一律是 prefab 实例：场景里只剩 Walls 一个 StaticBody2D
    const usedPrefabs = new Set(layout.buildings.map((building) => building.prefab));
    expect((tscn.match(/instance=ExtResource\("prefab_/g) ?? []).length).toBe(layout.buildings.length);
    expect((tscn.match(/type="StaticBody2D"/g) ?? []).length).toBe(1);

    // 每个用到的 prefab 都有自己的场景文件，且结构完整
    for (const prefab of usedPrefabs) {
      const file = join(dir, 'prefabs', `${prefab}.tscn`);
      expect(existsSync(file)).toBe(true);
      const prefabText = readFileSync(file, 'utf8');
      expect(prefabText).toContain('type="StaticBody2D"');
      expect(prefabText).toContain('[node name="Art"');
      expect(prefabText).toContain('[node name="Body" type="CollisionShape2D"');
    }

    // 每栋建筑的尺寸/入口靠属性覆盖，而不是复制节点树
    expect((tscn.match(/\[node name="Art" parent="Buildings\//g) ?? []).length).toBe(layout.buildings.length);
    expect((tscn.match(/\[node name="Body" parent="Buildings\//g) ?? []).length).toBe(layout.buildings.length);
    expect((tscn.match(/\[node name="Entrance" type="Marker2D" parent="Buildings\//g) ?? []).length)
      .toBe(layout.buildings.length);
    expect((tscn.match(/parent="Anchors"/g) ?? []).length).toBe(layout.anchors.length);
    expect(tscn).not.toContain('/>'); // Godot 4 的 ext_resource 用 ] 结尾
  });

  it('paints ground, roads and props as tile layers', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream godot tiles '));
    const result = exportGodotScene(layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');

    // 地形 / 道路两层（道具是 Props 下的 Sprite2D，不是瓦片层）
    expect((tscn.match(/type="TileMapLayer"/g) ?? []).length).toBe(2);
    expect(tscn).toContain('tile_set = ExtResource("2_tileset")');
    expect((tscn.match(/tile_map_data = PackedByteArray\(/g) ?? []).length).toBe(2);

    // 地形层必须铺满整张图：漏一格就会露出引擎底色
    const cells = layout.bounds.width * layout.bounds.height;
    expect(result.summary.tiles.cells).toBe(cells);
    expect(result.summary.tiles.roadCells).toBeGreaterThan(0);

    // tile_map_data：2 字节版本号 + 每格 12 字节
    const first = (tscn.match(/tile_map_data = PackedByteArray\(([^)]*)\)/) ?? [])[1] ?? '';
    const bytes = first.split(',').length;
    expect(bytes).toBe(2 + cells * 12);

    // atlas 与 TileSet 资源都要落盘，且每个地形至少一个瓦片
    expect(existsSync(join(dir, 'scene/tiles.png'))).toBe(true);
    const tres = readFileSync(join(dir, 'scene/tiles.tres'), 'utf8');
    expect(tres).toContain('TileSetAtlasSource');
    const tiles = (tres.match(/^\d+:0\/0 = 0$/gm) ?? []).length;
    expect(tiles).toBeGreaterThanOrEqual(5);
  });

  it('emits a navigation mesh built from walkable cells', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream godot nav '));
    const result = exportGodotScene(layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');

    expect(tscn).toContain('type="NavigationRegion2D"');
    expect(tscn).toContain('type="NavigationPolygon"');
    expect(result.summary.navPolygons).toBeGreaterThan(0);

    // 顶点按整数坐标去重：几何相邻的多边形必须共享同一批顶点索引，
    // 否则导航服务器不会把它们连通
    const vertices = Number((tscn.match(/vertices = PackedVector2Array\(([^)]*)\)/) ?? [])[1]?.split(',').length ?? 0) / 2;
    expect(vertices).toBeGreaterThan(0);
    expect(vertices).toBe(result.summary.navVertices);

    // 建筑与水面的格子不能出现在导航网格里
    const blockedCells = layout.buildings.reduce((sum, building) => sum + building.rect.w * building.rect.h, 0);
    const walkable = layout.bounds.width * layout.bounds.height - blockedCells;
    expect(result.summary.navPolygons).toBeLessThan(walkable);
    expect(exportGodotScene(layout, dir).summary.navPolygons).toBe(result.summary.navPolygons);
  });

  it('reports a summary that matches the layout', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream godot scene summary '));
    const result = exportGodotScene(layout, dir);
    expect(result.summary.buildings).toBe(layout.buildings.length);
    expect(result.summary.anchors).toBe(layout.anchors.length);
    expect(result.summary.prefabs).toBe(new Set(layout.buildings.map((b) => b.prefab)).size);
  });

  it('exports props as 2x2 sprites, not one-tile cells', () => {
    // 1 格瓦片装不下 96px 的素材：等比缩完只剩 13px 宽，远看是个点
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    expect(layout.props.length).toBeGreaterThan(10);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream props '));
    const result = exportGodotScene(layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');

    expect(tscn).toContain('node name="Props" type="Node2D"');
    expect(tscn).toContain('y_sort_enabled = true');
    // 每件道具一个 Sprite2D，共用一个 2×2 的图集（AtlasTexture 取格）
    expect((tscn.match(/type="Sprite2D" parent="Props"/g) ?? []).length).toBe(layout.props.length);
    expect(tscn).toContain('ExtResource("3_props")');
    expect(existsSync(join(dir, 'scene/props.png'))).toBe(true);

    // 2×2 的格子：props.png 每格 64px，横向排开（含全部 7 种，不只用到的那几种）
    const kinds = new Set(layout.props.map((prop) => prop.type));
    const png = readFileSync(join(dir, 'scene/props.png'));
    const width = png.readUInt32BE(16);
    expect(width % 64).toBe(0);
    expect(width / 64).toBeGreaterThanOrEqual(kinds.size);

    const tiles = result.summary.tiles as { propCells: number };
    expect(tiles.propCells).toBe(layout.props.length);
    // 一格只放一个道具：叠在一起引擎里只会画出一个，计数也会对不上
    const unique = new Set(layout.props.map((prop) => `${prop.at[0]},${prop.at[1]}`));
    expect(unique.size).toBe(layout.props.length);
  });
});

describe('builtin kit', () => {
  it('matches the editable json kit', () => {
    // 内置对象与 kits/*.json 必须一致，否则 CLI/Studio 与文档会悄悄分叉
    // 用 schema 归一化后再比：JSON 里省略的默认字段（如 mainRoad:false）会被补齐
    expect(parseKit(villageEuroKit)).toEqual(parseKit(JSON.parse(readFileSync(kitPath, 'utf8'))));
  });
});

describe('street grid on large maps', () => {
  it('adds secondary streets so a city is not one road across a field', () => {
    const city = { ...baseSpec, kind: 'city' as const, bounds: { width: 148, height: 116 } };
    const { layout, validation } = buildSceneWithTrace(city, kit);

    const streets = layout.roads.filter((road) => road.kind === 'street');
    expect(streets.length).toBeGreaterThan(4);
    // 街区网格应该让建筑数量显著高于只有一条主路时
    expect(layout.buildings.length).toBeGreaterThan(30);
    expect(validation.metrics.density).toBeGreaterThan(0.1);
    expect(validation.pass).toBe(true);
  });

  it('keeps villages on the simple cross road', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    expect(layout.roads.filter((road) => road.kind === 'street')).toHaveLength(0);
  });
});

describe('artwork layer', () => {
  it('generates one png per prefab with a manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamedream scene art '));
    const manifest = writeKitArtwork(kit, dir, { tileSize: 32 });
    expect(manifest.entries).toHaveLength(kit.prefabs.length);
    for (const entry of manifest.entries) {
      expect(existsSync(join(dir, entry.file))).toBe(true);
      expect(entry.width).toBeGreaterThan(0);
    }
    // 贴图尺寸必须贴合 footprint 上限，导出时才能按比例铺满
    const chapel = manifest.entries.find((entry) => entry.prefab === 'chapel');
    const prefab = kit.prefabs.find((item) => item.id === 'chapel');
    expect(chapel?.width).toBe((prefab?.footprint.maxWidth ?? 0) * 32);
  });

  it('uses Sprite2D when artwork is available and Polygon2D when not', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream scene art export '));
    writeKitArtwork(kit, join(dir, 'art'), { tileSize: 32 });

    const withArt = exportGodotScene(layout, join(dir, 'with'), { artDir: join(dir, 'art') });
    const sceneWith = readFileSync(join(dir, 'with', 'scene/scene.tscn'), 'utf8');
    expect(withArt.summary.textures).toBeGreaterThan(0);
    expect(sceneWith).toContain('scale = Vector2(');
    expect(existsSync(join(dir, 'with', 'scene/art', 'house-small.png'))).toBe(true);
    // 贴图挂在 prefab 上：换图改一个文件就够
    const prefabWithArt = readFileSync(join(dir, 'with', 'prefabs', 'house-small.tscn'), 'utf8');
    expect(prefabWithArt).toContain('type="Sprite2D"');
    expect(prefabWithArt).toContain('Texture2D" path="res://scene/art/house-small.png"');

    const without = exportGodotScene(layout, join(dir, 'without'));
    expect(without.summary.textures).toBe(0);
    const prefabWithout = readFileSync(join(dir, 'without', 'prefabs', 'house-small.tscn'), 'utf8');
    expect(prefabWithout).toContain('type="Polygon2D"');
    // 没有贴图时实例仍然用 scale 拉到 footprint
    const sceneWithout = readFileSync(join(dir, 'without', 'scene/scene.tscn'), 'utf8');
    expect(sceneWithout).toContain('[node name="Art" parent="Buildings/');
  });

  it('embeds artwork into the svg preview', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream scene art svg '));
    writeKitArtwork(kit, join(dir, 'art'), { tileSize: 32 });
    const art = new Map<string, Buffer>();
    const houseFile = join(dir, 'art', kit.id, 'house-small.png');
    art.set('house-small', readFileSync(houseFile));
    const svg = renderSceneSvg(layout, { art });
    expect(svg).toContain('<image');
    expect(svg).toContain('data:image/png;base64,');
    // 没给素材的 prefab 仍然是色块
    expect(svg).toContain('<rect');
  });
});

describe('billboard artwork', () => {
  it('anchors sprites to the footprint bottom and keeps the aspect ratio', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream scene billboard '));
    writeKitArtwork(kit, join(dir, 'art'), { tileSize: 32 });

    const tiled = exportGodotScene(layout, join(dir, 'tile'), { artDir: join(dir, 'art') });
    const billboard = exportGodotScene(layout, join(dir, 'billboard'), {
      artDir: join(dir, 'art'),
      artStyle: 'billboard',
    });
    expect(tiled.summary.textures).toBe(billboard.summary.textures);

    const scene = readFileSync(join(dir, 'billboard', 'scene/scene.tscn'), 'utf8');
    // 等宽 + 底边对齐：每栋建筑实例都覆盖 centered 与 offset
    // （道具 Sprite2D 也写 centered=false，所以只数 Buildings 下的）
    expect((scene.match(/\[node name="Art" parent="Buildings\//g) ?? []).length).toBe(layout.buildings.length);
    expect(scene).toMatch(/offset = Vector2\(-[\d.]+, -[\d.]+\)/);
    // tile 模式不写负偏移：贴图直接铺满 footprint
    const tiledScene = readFileSync(join(dir, 'tile', 'scene/scene.tscn'), 'utf8');
    expect((tiledScene.match(/offset = Vector2\(0, 0\)/g) ?? []).length).toBe(layout.buildings.length);
  });
});

describe('settlement structure', () => {
  const town = { ...baseSpec, id: 'stonecross', kind: 'town' as const, bounds: { width: 120, height: 96 } };
  const distanceTo = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
    Math.max(Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w), 0), Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h), 0));

  it('lines houses up along the street instead of scattering them', () => {
    const { layout, validation } = buildSceneWithTrace(town, kit);
    const walls = layout.buildings.filter((building) => building.typology === 'street-wall');

    // 大多数建筑应该贴街，而不是独立撒在地块中央
    expect(walls.length / layout.buildings.length).toBeGreaterThan(0.6);
    // 且相当一部分是共墙联排（不是一排独栋各留 2 格缝）
    expect(validation.metrics.attachedShare).toBeGreaterThan(0.3);
    expect(validation.metrics.standalone).toBe(0);
    expect(validation.pass).toBe(true);
  });

  it('carves a back lane behind a deep row, and every door stays reachable', () => {
    const { layout, validation } = buildSceneWithTrace(town, kit);
    const lanes = layout.roads.filter((road) => road.id.startsWith('lane-'));
    expect(lanes.length).toBeGreaterThan(2);
    // 巷道切出来以后，后排的门必须仍然能从出生点走到
    expect(validation.metrics.entranceCoverage).toBe(1);
    expect(validation.issues).toEqual([]);
  });

  it('gives courtyard lots a yard behind the house', () => {
    const { layout } = buildSceneWithTrace(town, kit);
    const courtyards = layout.buildings.filter((building) => building.typology === 'courtyard');
    expect(courtyards.length).toBeGreaterThan(0);
    // 带院落的宅子不会把地块占满：同一块地里要有绿地
    const yards = layout.lots.filter((lot) => lot.kind === 'green');
    expect(yards.length).toBeGreaterThan(0);
  });

  it('places a required civic building within sight of the square', () => {
    const { layout } = buildSceneWithTrace({ ...baseSpec, required: ['chapel', 'market-hall'] }, kit);
    const plaza = layout.lots.find((lot) => lot.kind === 'plaza')?.rect;
    expect(plaza).toBeDefined();
    const civic = layout.buildings.filter(
      (building) => building.role === 'civic' && distanceTo(building.rect, plaza as never) <= 5,
    );
    expect(civic.length).toBeGreaterThan(0);
  });
});

describe('skyline', () => {
  const townSpec = {
    ...baseSpec,
    id: 'skyline',
    kind: 'town' as const,
    bounds: { width: 120, height: 96 },
    required: ['market-hall', 'chapel', 'tavern'],
  };

  const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);
  const floorsOfBand = (layout: SceneLayout, band: string) =>
    layout.buildings.filter((building) => building.band === band).map((building) => building.floors);

  it('stacks height by frontage: main street tall, back lanes low', () => {
    const { layout } = buildScene(parseSceneSpec(townSpec), kit);
    const main = floorsOfBand(layout, 'main');
    const street = floorsOfBand(layout, 'street');
    const back = floorsOfBand(layout, 'back');

    expect(main.length).toBeGreaterThan(3);
    expect(street.length).toBeGreaterThan(10);
    expect(back.length).toBeGreaterThan(5);
    // 主街 > 次级街 > 背巷。这条链断了，"天际线"就退回成一把随机方块
    expect(mean(main)).toBeGreaterThan(mean(street) + 0.4);
    expect(mean(street)).toBeGreaterThan(mean(back) + 0.4);
    // 主街临街至少三层：一层商铺不像主街
    expect(Math.min(...main)).toBeGreaterThanOrEqual(3);
    // 背巷最多两层
    expect(Math.max(...back)).toBeLessThanOrEqual(2);
  });

  it('caps floors by settlement size instead of by luck', () => {
    const camp = buildScene(parseSceneSpec({
      ...baseSpec,
      kind: 'camp' as const,
      bounds: { width: 56, height: 48 },
      required: ['smithy'],
    }), kit).layout;
    expect(camp.buildings.length).toBeGreaterThan(5);
    // 营地全是棚屋：一条主街也救不出四层楼
    expect(Math.max(...camp.buildings.map((b) => b.floors))).toBeLessThanOrEqual(2);

    const town = buildScene(parseSceneSpec(townSpec), kit).layout;
    expect(Math.max(...town.buildings.map((b) => b.floors))).toBeLessThanOrEqual(4);
    expect(Math.min(...town.buildings.map((b) => b.floors))).toBeGreaterThanOrEqual(1);
  });

  it('casts a longer shadow for taller buildings in the preview', () => {
    const { layout } = buildScene(parseSceneSpec(townSpec), kit);
    const svg = renderSceneSvg(layout);
    const shadows = svg.match(/fill="#000000"/g) ?? [];
    // 平房（1 层、无高差）不投影；其余每栋一道，高度只靠这道影子表达
    const expected = layout.buildings.filter((building) => building.floors > 1 || building.elevation > 0).length;
    expect(shadows.length).toBe(expected);
    expect(expected).toBeGreaterThan(layout.buildings.length / 2);
  });

  it('writes the floor count into the exported scene as node metadata', () => {
    const { layout } = buildScene(parseSceneSpec(townSpec), kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream floors '));
    const result = exportGodotScene(layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');

    // 引擎侧要读得到高度：不然"楼多高"只存在于 layout.json，游戏里还是平的
    const metas = tscn.match(/^metadata\/floors = (\d+)$/gm) ?? [];
    expect(metas.length).toBe(layout.buildings.length);
    const sum = metas.reduce((total, line) => total + Number(line.split('= ')[1]), 0);
    expect(sum).toBe(layout.buildings.reduce((total, building) => total + building.floors, 0));
    const floors = result.summary.floors as { mean: number; max: number };
    expect(floors.max).toBe(Math.max(...layout.buildings.map((b) => b.floors)));
  });
});

describe('scene interactions', () => {
  const spec = {
    ...baseSpec,
    id: 'shops',
    kind: 'town' as const,
    bounds: { width: 110, height: 92 },
    required: ['tavern', 'chapel', 'market-hall', 'smithy'],
    water: 'none' as const,
  };

  it('turns kit semantics into interaction points on each door', () => {
    const parsed = parseSceneSpec(spec);
    const { layout, grid } = buildScene(parsed, kit);
    const spawn = layout.anchors.find((anchor) => anchor.kind === 'spawn') as { at: [number, number] };
    const validation = validateScene(layout, parsed, (x, y) => grid.walkable(x, y), grid.flood(spawn.at[0], spawn.at[1]));
    expect(layout.interactions.length).toBeGreaterThan(3);

    const kinds = new Set(layout.interactions.map((item) => item.kind));
    for (const expected of ['rest', 'shop', 'worship', 'trade', 'craft']) {
      expect(kinds.has(expected)).toBe(true);
    }
    // 交互点站在正门那一格：玩家走到门口就能触发，不需要另一套坐标约定
    for (const item of layout.interactions) {
      const building = layout.buildings.find((entry) => entry.id === item.building);
      expect(building).toBeDefined();
      expect(item.at).toEqual((building as { entrance: [number, number] }).entrance);
      expect(grid.walkable(item.at[0], item.at[1])).toBe(true);
    }
    expect(validation.metrics.interactions).toBe(layout.interactions.length);
    expect(validation.metrics.interactionKinds).toBe(kinds.size);
  });

  it('flags an interaction point that no longer stands on a reachable cell', () => {
    const { layout } = buildScene(parseSceneSpec(spec), kit);
    // 把第一个交互点推到墙里：这类错在游戏里表现为"门就在眼前但点不动"
    const broken: SceneLayout = {
      ...layout,
      interactions: layout.interactions.map((item, index) => (index === 0 ? { ...item, at: [-3, -3] } : item)),
    };
    const validation = validateScene(broken, parseSceneSpec(spec), () => true, new Set(['0,0']));
    expect(validation.issues.map((issue) => issue.code)).toContain('interaction-blocked');
  });

  it('exports each interaction as an Area2D carrying its kind', () => {
    const { layout } = buildScene(parseSceneSpec(spec), kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream interactions '));
    const result = exportGodotScene(layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');

    expect((tscn.match(/parent="Interactions"/g) ?? []).length).toBe(layout.interactions.length);
    // 游戏侧认 metadata 不认节点名
    for (const item of layout.interactions) {
      expect(tscn).toContain(`metadata/kind = "${item.kind}"`);
      expect(tscn).toContain(`metadata/building = "${item.building}"`);
    }
    const summary = result.summary as { interactions: number; interactionKinds: string[] };
    expect(summary.interactions).toBe(layout.interactions.length);
    expect(summary.interactionKinds).toEqual([...new Set(layout.interactions.map((item) => item.kind))].sort());
    // 形状必须真的给了：没有 CollisionShape2D 的 Area2D 永远不会触发
    const shapes = tscn.slice(tscn.indexOf('node name="Interactions"'));
    expect((shapes.match(/type="CollisionShape2D"/g) ?? []).length).toBeGreaterThanOrEqual(layout.interactions.length);
  });
});

describe('prefab nodes from the kit', () => {
  const spec = {
    ...baseSpec,
    id: 'nodes',
    kind: 'town' as const,
    bounds: { width: 110, height: 92 },
    required: ['tavern', 'chapel', 'market-hall'],
    water: 'none' as const,
  };

  it('carries lights, zones and markers from the kit into prefab scenes', () => {
    const { layout } = buildScene(parseSceneSpec(spec), kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream prefab nodes '));
    const result = exportGodotScene(layout, dir);

    // 酒馆：门口一盏灯 + 一块招牌位
    const tavern = readFileSync(join(dir, 'prefabs/tavern.tscn'), 'utf8');
    expect(tavern).toContain('type="PointLight2D"');
    expect(tavern).toContain('type="Marker2D"');
    expect(tavern).toContain('texture = ExtResource("2_light")');
    expect(tavern).toContain('energy = 1.2');
    // PointLight2D 没有贴图就什么都不画：贴图必须真的落盘
    expect(existsSync(join(dir, 'scene/light.png'))).toBe(true);

    // 集市大厅：门口一块交互区，形状用子资源
    const market = readFileSync(join(dir, 'prefabs/market-hall.tscn'), 'utf8');
    expect(market).toContain('type="Area2D"');
    expect(market).toContain('[sub_resource type="RectangleShape2D" id="area_0"]');
    expect(market).toContain('parent="MarketStall"');

    const nodes = result.summary.prefabNodes as { lights: number; zones: number; markers: number };
    const expected = (type: string) => layout.buildings.reduce((sum, building) => {
      const prefab = kit.prefabs.find((entry) => entry.id === building.prefab);
      return sum + (prefab?.nodes ?? []).filter((node) => node.type === type).length;
    }, 0);
    expect(nodes.lights).toBe(expected('light'));
    expect(nodes.zones).toBe(expected('area'));
    expect(nodes.markers).toBe(expected('marker'));
    expect(nodes.lights).toBeGreaterThan(0);
  });

  it('moves the node with the instance and keeps it at the door', () => {
    const { layout } = buildScene(parseSceneSpec(spec), kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream prefab anchor '));
    exportGodotScene(layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');

    // 实例名现在是 `<prefab>-<序号>`，序号按绘制顺序分配，测试不该自己再算一遍；
    // 直接从产物里按坐标反查节点名，顺便验证"每栋楼都在自己的格位上"。
    const nameAt = new Map<string, string>();
    for (const match of tscn.matchAll(
      /\[node name="([^"]+)" parent="Buildings" instance=ExtResource\("prefab_([^"]+)"\)\]\nposition = Vector2\((-?[\d.]+), (-?[\d.]+)\)/g,
    )) {
      nameAt.set(`${match[3]},${match[4]}`, match[1] as string);
    }

    // 每个带节点的 prefab 实例都要覆盖子节点位置；index 必须对上 prefab 里的顺序
    for (const building of layout.buildings) {
      const prefab = kit.prefabs.find((entry) => entry.id === building.prefab);
      const declared = prefab?.nodes ?? [];
      const instanceName = nameAt.get(`${building.rect.x * 32},${building.rect.y * 32}`);
      expect(instanceName, `no instance for ${building.id}`).toBeTruthy();
      // 名字里带类型：地编接手时靠名字就知道这栋是什么
      expect(instanceName!.startsWith(`${building.prefab}-`)).toBe(true);
      if (declared.length === 0) continue;
      for (const [offset, node] of declared.entries()) {
        const override = new RegExp(
          `\\[node name="${node.name}" parent="Buildings/${instanceName}" index="${offset + 2}"\\]\\nposition = Vector2\\(([-\\d.]+), ([-\\d.]+)\\)`,
        );
        const match = tscn.match(override);
        expect(match).not.toBeNull();
        const [px, py] = [Number(match?.[1]), Number(match?.[2])];
        if (node.props.anchor === 'entrance') {
          // 门朝哪边是逐栋算的，灯必须跟着门走，而不是钉在比例位置上
          const expectedX = building.entrance[0] * 32 - building.rect.x * 32 + 16;
          const expectedY = building.entrance[1] * 32 - building.rect.y * 32 + 16;
          expect(px).toBeCloseTo(expectedX, 1);
          expect(py).toBeCloseTo(expectedY, 1);
        } else {
          expect(px).toBeCloseTo(node.at[0] * building.rect.w * 32, 1);
          expect(py).toBeCloseTo(node.at[1] * building.rect.h * 32, 1);
        }
      }
    }
  });
});

describe('street network parameters', () => {
  const townAt = (roads: Record<string, number>) => parseSceneSpec({
    ...baseSpec,
    id: 'streets',
    kind: 'town' as const,
    bounds: { width: 120, height: 96 },
    required: ['tavern'],
    roads,
  });

  it('defaults to 4 / 2 / 18 so old specs keep the same network', () => {
    const spec = parseSceneSpec({ ...baseSpec });
    expect(spec.roads).toEqual({ mainWidth: 4, streetWidth: 2, spacing: 18 });

    const { layout } = buildScene(townAt({}), kit);
    expect(new Set(layout.roads.filter((road) => road.kind === 'main').map((road) => road.width))).toEqual(new Set([4]));
    const streets = layout.roads.filter((road) => road.kind === 'street');
    expect(streets.length).toBeGreaterThan(4);
    expect(new Set(streets.map((road) => road.width))).toEqual(new Set([2]));
  });

  it('honours narrow and wide widths all the way to the exported tiles', () => {
    const narrow = buildScene(townAt({ mainWidth: 2, streetWidth: 1, spacing: 13 }), kit).layout;
    expect(new Set(narrow.roads.filter((road) => road.kind === 'main').map((road) => road.width))).toEqual(new Set([2]));
    expect(new Set(narrow.roads.filter((road) => road.kind === 'street').map((road) => road.width))).toEqual(new Set([1]));

    const wide = buildScene(townAt({ mainWidth: 6, streetWidth: 3, spacing: 20 }), kit).layout;
    const wideMain = wide.roads.find((road) => road.id === 'road-main-h');
    expect(wideMain?.width).toBe(6);
    // 主路不能比次级街窄——否则"宽主路"只是个数字
    for (const street of wide.roads.filter((road) => road.kind === 'street')) {
      expect(street.width).toBeLessThan(6);
    }
  });

  it('uses the spacing to decide how dense the grid is', () => {
    const dense = buildScene(townAt({ spacing: 13 }), kit).layout;
    const sparse = buildScene(townAt({ spacing: 30 }), kit).layout;
    const count = (layout: SceneLayout) => layout.roads.filter((road) => road.kind === 'street').length;
    expect(count(dense)).toBeGreaterThan(count(sparse));
  });

  it('lines the road tiles up with the walkable band, not one cell off', () => {
    // 折线坐标是"带宽的中心格"，贴图按 p - floor((w-1)/2) 还原。
    // 这条守的是一个老 bug：4 格宽的主路整体偏一格，路面压在旁边的地块上。
    const { layout } = buildScene(townAt({}), kit);
    const atlas = renderTileAtlas(layout);
    const layers = buildTileLayers(layout, atlas);
    // 横向主路：宽度在 y 上，折线给的是带宽中心那一行
    const main = layout.roads.find((road) => road.id === 'road-main-h');
    expect(main).toBeDefined();
    const [, cy] = (main as { points: Array<[number, number]> }).points[0];
    const width = (main as { width: number }).width;
    const top = cy - Math.floor((width - 1) / 2);

    // 取路中段的一列，看这一列上是不是正好 width 格
    const middle = (main as { points: Array<[number, number]> }).points[0][0] + 20;
    const column = layers.roads.filter((cell) => cell.x === middle && cell.y >= top && cell.y < top + width);
    expect(column).toHaveLength(width);
    expect(layers.roads.some((cell) => cell.x === middle && cell.y === top - 1)).toBe(false);

    // 这几格在栅格里也必须是 road：贴图和"能不能走"说的是同一件事
    const { grid } = buildScene(townAt({}), kit);
    for (let y = top; y < top + width; y += 1) expect(grid.get(middle, y)).toBe('road');
  });

  it('keeps every door reachable when the main road is only two tiles wide', () => {
    const built = buildScene(townAt({ mainWidth: 2, streetWidth: 1, spacing: 13 }), kit);
    const spawn = built.layout.anchors.find((anchor) => anchor.kind === 'spawn');
    const reachable = built.grid.flood((spawn as { at: [number, number] }).at[0], (spawn as { at: [number, number] }).at[1]);
    const validation = validateScene(
      built.layout,
      townAt({ mainWidth: 2, streetWidth: 1, spacing: 13 }),
      (x, y) => built.grid.walkable(x, y),
      reachable,
    );
    expect(validation.issues).toEqual([]);
    expect(validation.metrics.entranceCoverage).toBe(1);
  });
});

describe('unmet requests', () => {
  it('defaults to an empty list so old specs keep parsing', () => {
    const spec = parseSceneSpec({ ...baseSpec });
    expect(spec.unmet).toEqual([]);
  });

  it('keeps declared gaps and reports them as a metric', () => {
    const spec = { ...baseSpec, unmet: ['spring source', 'mine (no mine prefab)'] };
    const { layout, validation } = buildSceneWithTrace(spec, kit);
    // 声明 unmet 不该让布局失败：求解器没这个能力不是布局的错
    expect(validation.pass).toBe(true);
    expect(validation.metrics.unmet).toBe(2);
    expect(layout.buildings.length).toBeGreaterThan(0);
  });
});

describe('coast, walls and elevation', () => {
  const walkFromSpawn = (spec: Record<string, unknown>) => {
    const parsed = parseSceneSpec(spec);
    const { layout, grid } = buildScene(parsed, kit);
    const spawn = layout.anchors.find((anchor) => anchor.kind === 'spawn');
    expect(spawn).toBeDefined();
    const reachable = grid.flood((spawn as { at: [number, number] }).at[0], (spawn as { at: [number, number] }).at[1]);
    const validation = validateScene(layout, parsed, (x, y) => grid.walkable(x, y), reachable);
    return { layout, grid, validation, reachable };
  };

  it('defaults to no walls and flat ground so old specs keep parsing', () => {
    const spec = parseSceneSpec({ ...baseSpec });
    expect(spec.water).toBe('river');
    expect(spec.walls.enabled).toBe(false);
    expect(spec.elevation.levels).toBe(0);
  });

  it('fills one edge with sea, a wavy shore and a sand rim', () => {
    const spec = { ...baseSpec, water: 'coast' as const, bounds: { width: 100, height: 88 } };
    const { layout, validation } = walkFromSpawn(spec);

    expect(layout.coastSide).not.toBeNull();
    expect(validation.pass).toBe(true);
    // 海占了可观的一块，但没把整张图淹掉
    expect(validation.metrics.waterRatio).toBeGreaterThan(0.06);
    expect(validation.metrics.waterRatio).toBeLessThan(0.35);

    // 岸线必须起伏：如果所有列的水深都一样，那就是一条直边，不是海岸
    const sea = layout.lots.filter((lot) => lot.kind === 'water');
    expect(sea.length).toBeGreaterThan(0);
    const pressedIntoLand = sea.every((lot) => {
      const side = layout.coastSide as number;
      if (side === 1) return lot.rect.x + lot.rect.w === layout.bounds.width;
      if (side === 3) return lot.rect.x === 0;
      if (side === 0) return lot.rect.y === 0;
      return lot.rect.y + lot.rect.h === layout.bounds.height;
    });
    expect(pressedIntoLand).toBe(true);

    // 没有一栋房子站在海里
    const inSea = layout.buildings.filter((building) =>
      sea.some((lot) =>
        building.rect.x < lot.rect.x + lot.rect.w
        && lot.rect.x < building.rect.x + building.rect.w
        && building.rect.y < lot.rect.y + lot.rect.h
        && lot.rect.y < building.rect.y + building.rect.h));
    expect(inSea).toEqual([]);
    expect(validation.metrics.entranceCoverage).toBe(1);
  });

  it('rings a walled town with gates on every road that crosses it', () => {
    const spec = {
      ...baseSpec,
      kind: 'town' as const,
      bounds: { width: 120, height: 100 },
      walls: { enabled: true, thickness: 1, setback: 3 },
    };
    const { layout, grid, validation } = walkFromSpawn(spec);

    expect(layout.walls.length).toBeGreaterThan(3);
    expect(layout.gates.length).toBeGreaterThan(0);
    expect(validation.issues).toEqual([]);
    expect(validation.metrics.entranceCoverage).toBe(1);

    // 墙不能盖住房子，也不能站在出生点/出口上
    const overlapsWall = layout.buildings.filter((building) =>
      layout.walls.some((wall) =>
        building.rect.x < wall.rect.x + wall.rect.w
        && wall.rect.x < building.rect.x + building.rect.w
        && building.rect.y < wall.rect.y + wall.rect.h
        && wall.rect.y < building.rect.y + building.rect.h));
    expect(overlapsWall).toEqual([]);
    for (const anchor of layout.anchors) {
      expect(grid.walkable(anchor.at[0], anchor.at[1])).toBe(true);
    }
    // 墙内的房子走不到墙外的话，城门就是画上去的
    expect(validation.metrics.reachableCells).toBeGreaterThan(0);
  });

  it('cuts terraces into the map and keeps a ramp wherever a road crosses a cliff', () => {
    const spec = {
      ...baseSpec,
      bounds: { width: 96, height: 104 },
      elevation: { levels: 2, step: 13, from: 'north' as const },
    };
    const { layout, grid, validation } = walkFromSpawn(spec);

    expect(layout.cliffs.length).toBeGreaterThan(4);
    expect(layout.ramps.length).toBeGreaterThan(0);
    expect(layout.terraces.length).toBe(3);
    expect(validation.pass).toBe(true);
    expect(validation.metrics.entranceCoverage).toBe(1);

    // 城市真的分成了高台与低地，而不是全在同一级
    const levels = new Set(layout.buildings.map((building) => building.elevation));
    expect(levels.size).toBeGreaterThan(1);

    // 崖壁不可通行；坡道可通行（否则整座山会被一刀切断）
    for (const cliff of layout.cliffs) {
      for (let y = cliff.rect.y; y < cliff.rect.y + cliff.rect.h; y += 1) {
        for (let x = cliff.rect.x; x < cliff.rect.x + cliff.rect.w; x += 1) {
          expect(grid.walkable(x, y)).toBe(false);
        }
      }
    }
    for (const ramp of layout.ramps) {
      expect(grid.walkable(ramp.rect.x, ramp.rect.y)).toBe(true);
    }
  });

  it('places every required prefab on a cramped terraced map', () => {
    // 这条是真实批次里的 badcase：72×60 上切三级台阶，四条必需建筑，
    // 结果 smithy / tavern 没落地。根因不是放不下，是院落尝试失败时
    // 把队列里的必需项吃掉了（房子没盖，需求也没了）
    const spec = {
      ...baseSpec,
      seed: 1,
      bounds: { width: 72, height: 60 },
      required: ['house-small', 'house-long', 'smithy', 'tavern'],
      water: 'none' as const,
      elevation: { levels: 3, step: 12, from: 'north' as const },
    };
    const { layout, validation, grid } = walkFromSpawn(spec);
    const placed = new Set(layout.buildings.map((building) => building.prefab));
    for (const required of spec.required) expect(placed.has(required)).toBe(true);
    expect(validation.issues).toEqual([]);
    // 门必须落在能站的格子上：台阶地形里房子常紧贴崖壁
    for (const building of layout.buildings) {
      expect(grid.walkable(building.entrance[0], building.entrance[1])).toBe(true);
    }
  });

  it('flags a wall ring that closed itself with no gate', () => {
    const spec = {
      ...baseSpec,
      kind: 'town' as const,
      bounds: { width: 120, height: 100 },
      walls: { enabled: true, thickness: 1, setback: 3 },
    };
    const { layout } = buildScene(parseSceneSpec(spec), kit);
    // 人为把门洞去掉：只剩墙、没有缺口，就是"把玩家关起来"
    const sealed: SceneLayout = { ...layout, gates: [] };
    const validation = validateScene(sealed, parseSceneSpec(spec), () => true, new Set(['0,0']));
    expect(validation.issues.map((issue) => issue.code)).toContain('sealed-walls');
  });

  it('exports wall and cliff collision so the engine agrees with the layout', () => {
    const walled = buildScene(parseSceneSpec({
      ...baseSpec,
      kind: 'town' as const,
      bounds: { width: 120, height: 100 },
      walls: { enabled: true, thickness: 1, setback: 3 },
    }), kit);
    const dir = mkdtempSync(join(tmpdir(), 'gd-walls-'));
    exportGodotScene(walled.layout, dir);
    const tscn = readFileSync(join(dir, 'scene/scene.tscn'), 'utf8');
    // 墙的碰撞体挂在 TownWalls 下；数父节点比自己切字符串稳
    const wallBodies = tscn.match(/parent="TownWalls"/g) ?? [];
    expect(wallBodies.length).toBe(walled.layout.walls.length);
    expect(tscn).toContain('node name="Gates"');
    // 门洞必须是 Marker2D：门是"能过去的地方"，碰撞交给导航
    expect((tscn.match(/parent="Gates"/g) ?? []).length).toBe(walled.layout.gates.length);

    const terraced = buildScene(parseSceneSpec({
      ...baseSpec,
      bounds: { width: 96, height: 104 },
      elevation: { levels: 2, step: 13, from: 'north' as const },
    }), kit);
    const cliffDir = mkdtempSync(join(tmpdir(), 'gd-cliffs-'));
    exportGodotScene(terraced.layout, cliffDir);
    const cliffTscn = readFileSync(join(cliffDir, 'scene/scene.tscn'), 'utf8');
    expect((cliffTscn.match(/parent="Cliffs"/g) ?? []).length).toBe(terraced.layout.cliffs.length);
  });
});

describe('builtin kits', () => {
  it('every builtin kit passes the schema and is addressable by id', () => {
    for (const entry of builtinKits) {
      // 内置 kit 是"运行时唯一真相"：坏了不会有文件级错误，只会在某次构建里悄悄退化成默认
      expect(() => kitSchema.parse(entry), entry.id).not.toThrow();
      expect(findBuiltinKit(entry.id)?.id).toBe(entry.id);
    }
  });

  it('lays a sect arena out as a yard, not a shopping street', () => {
    // 换调色板没用：演武场要的是"中心一块台、外圈弟子房"，
    // 而角色决定了求解器把它贴街摆还是落地摆。
    const spec = {
      ...baseSpec,
      id: 'sect-yard',
      name: '宗门演武场',
      kind: 'camp' as const,
      kitId: 'sect-arena',
      bounds: { width: 64, height: 56 },
      required: ['spar-platform'],
      water: 'none' as const,
      decor: 0.35,
    };
    const { layout, validation } = buildSceneWithTrace(spec, sectArenaKit);
    expect(validation.pass).toBe(true);

    const prefabs = layout.buildings.map((building) => building.prefab);
    expect(prefabs).toContain('spar-platform');
    // 村落套件的建筑一件都不该出现：kit 一旦串味，产物就不是"演武场"了
    expect(prefabs.some((id) => ['house-small', 'house-long', 'tavern', 'smithy'].includes(id))).toBe(false);

    // 演武台必须是这块地最大的一栋：中心是场地，不是房子
    const platform = layout.buildings.find((building) => building.prefab === 'spar-platform');
    expect(platform).toBeTruthy();
    const area = (building: { rect: { w: number; h: number } }): number => building.rect.w * building.rect.h;
    for (const other of layout.buildings) {
      if (other === platform) continue;
      expect(area(platform!)).toBeGreaterThanOrEqual(area(other));
    }

    // 门都得能走到：入口覆盖率是"能走通"的硬指标
    expect(validation.metrics.entranceCoverage).toBe(1);
  });
});

describe('arena layouts', () => {
  it('carves the pond the spec asks for', () => {
    /**
     * spec 里写着 `water: pond` 而演武场从来不实现它：「九天雷池」这个名字里的雷池
     * 在图上一个水格都没有。水面还得是可走的反面——不能把某条路掐断。
     */
    const spec = {
      ...baseSpec,
      id: 'sect-pond',
      name: '九天雷池',
      kind: 'arena' as const,
      preset: 'ring' as const,
      kitId: 'sect-arena',
      bounds: { width: 44, height: 44 },
      required: ['spar-platform'],
      water: 'pond' as const,
      decor: 0.2,
      walls: { enabled: false, thickness: 1, setback: 2 },
    };
    const { layout, validation } = buildSceneWithTrace(spec, sectArenaKit);
    const ponds = layout.lots.filter((lot) => lot.kind === 'water');
    expect(ponds).toHaveLength(1);
    // 缩到能放下为止，但不该缩成一条缝
    expect(ponds[0]!.rect.w).toBeGreaterThanOrEqual(3);
    expect(ponds[0]!.rect.h).toBeGreaterThanOrEqual(3);
    // 加了水面之后仍然"门都能走到"——水面不可走，压住通道就是死局
    expect(validation.pass).toBe(true);
  });

  it('leaves no water when the spec says none', () => {
    const spec = {
      ...baseSpec,
      id: 'sect-dry',
      name: '干场',
      kind: 'arena' as const,
      kitId: 'sect-arena',
      bounds: { width: 44, height: 44 },
      required: ['spar-platform'],
      water: 'none' as const,
      decor: 0.2,
      walls: { enabled: false, thickness: 1, setback: 2 },
    };
    const { layout } = buildSceneWithTrace(spec, sectArenaKit);
    expect(layout.lots.filter((lot) => lot.kind === 'water')).toHaveLength(0);
  });

  const arenaSpec = {
    ...baseSpec,
    id: 'sect-ground',
    name: '演武场',
    kind: 'arena' as const,
    kitId: 'sect-arena',
    bounds: { width: 76, height: 60 },
    required: ['spar-platform'],
    water: 'none' as const,
    decor: 0.3,
    walls: { enabled: true, thickness: 1, setback: 3 },
  };

  const overlap = (
    a: { x: number; y: number; w: number; h: number },
    b: { x: number; y: number; w: number; h: number },
  ): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  it('is an open ground with four avenues, not a street grid', () => {
    const { layout, validation } = buildSceneWithTrace(arenaSpec, sectArenaKit);
    expect(validation.pass).toBe(true);

    // 中心是一块广场；聚落那套的绿地一块都不该有（绿地=没排下房子的地块）
    const plaza = layout.lots.find((lot) => lot.kind === 'plaza');
    expect(plaza).toBeTruthy();
    expect(layout.lots.filter((lot) => lot.kind === 'green').length).toBe(0);
    expect(layout.roads.length).toBe(4);

    // 除台子外，建筑都在广场之外：广场里必须是能打的空地
    for (const building of layout.buildings) {
      if (building.prefab === 'spar-platform') continue;
      expect(overlap(building.rect, plaza!.rect), `${building.prefab} 压在广场里`).toBe(false);
    }
    // 台子在广场里，而且是最大的一栋
    const platform = layout.buildings.find((building) => building.prefab === 'spar-platform');
    expect(platform).toBeTruthy();
    expect(overlap(platform!.rect, plaza!.rect)).toBe(true);
    const area = (building: { rect: { w: number; h: number } }): number => building.rect.w * building.rect.h;
    for (const other of layout.buildings) {
      if (other.id === platform!.id) continue;
      expect(area(platform!)).toBeGreaterThan(area(other));
    }
  });

  it('wraps the ground in walls that open on every avenue', () => {
    const { layout } = buildSceneWithTrace(arenaSpec, sectArenaKit);
    expect(layout.walls.length).toBeGreaterThan(0);
    // 四条甬道就是四个门洞；墙围死等于把人关在里面
    expect(layout.gates).toHaveLength(4);
    // 每个门洞都要落在某条甬道上：门不开在路上，等于没门。
    // 四条边各开一个，靠 facing 去重就能验——重复开在同一面说明墙被切错了。
    expect(new Set(layout.gates.map((gate) => gate.facing)).size).toBe(4);
    for (const gate of layout.gates) {
      const nearRoad = layout.roads.some((road) => road.points.some(([x, y]) =>
        Math.abs(x - gate.at[0]) <= gate.width && Math.abs(y - gate.at[1]) <= gate.width));
      expect(nearRoad, `gate ${gate.id} 不在甬道上`).toBe(true);
    }
  });

  it('keeps every door reachable from the spawn', () => {
    const { layout, validation } = buildSceneWithTrace(arenaSpec, sectArenaKit);
    expect(layout.buildings.length).toBeGreaterThan(5);
    expect(validation.metrics.entranceCoverage).toBe(1);
    // 空地要占大头：演武场不是街区，建筑不能超过三分之一
    expect(validation.metrics.density).toBeLessThan(0.33);
  });
});

describe('kit picking', () => {
  it('reads the prompt, not the language', () => {
    // 套件要在跑模型之前定下来，所以只能是关键词；关键是别把"演武场"配成村落
    expect(pickKitForPrompt('宗门后山的演武场，中间一块石台')?.id).toBe('sect-arena');
    expect(pickKitForPrompt('a sparring ring inside the sect')?.id).toBe('sect-arena');
    expect(pickKitForPrompt('江南水乡的青瓦客栈')?.id).toBe('village-cn');
    // 认不出来就返回 undefined，交回默认套件——不要瞎猜
    expect(pickKitForPrompt('一个靠河的村子')).toBeUndefined();
    expect(pickKitForPrompt('')).toBeUndefined();
  });

  it('pairs an arena with a kit that has a platform', () => {
    expect(defaultKitForKind('arena').id).toBe('sect-arena');
    expect(defaultKitForKind('village').id).toBe('village-euro');
  });
});

describe('handoff checks', () => {
  it('passes a fresh export and names every check', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream handoff report '));
    const result = exportGodotScene(layout, dir, { flat: true });

    expect(result.handoff.map((check) => check.id)).toEqual([
      'tiles-complete',
      'tileset-unique',
      'tiles-native',
      'tiles-usable',
      'entrances-free',
      'names-readable',
      'prefabs-present',
      'script-guarded',
      'instances-match',
      'walls-gated',
    ]);
    // 刚导出的东西必须全绿，否则这条闸门等于没有
    const failed = result.handoff.filter((check) => !check.pass);
    expect(failed.map((check) => `${check.id}: ${check.detail}`)).toEqual([]);
  });

  it('fails the entrance check when a door lands inside another building', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const broken = structuredClone(layout);
    const host = broken.buildings[0];
    const guest = broken.buildings[1];
    // 把第二栋的门塞进第一栋的身体里：引擎里那扇门永远走不到
    guest.entrance = [host.rect.x + 1, host.rect.y + 1];

    const dir = mkdtempSync(join(tmpdir(), 'gamedream handoff blocked '));
    const result = exportGodotScene(broken, dir, { flat: true });
    const check = result.handoff.find((item) => item.id === 'entrances-free');
    expect(check?.pass).toBe(false);
    expect(check?.detail).toContain(guest.id);
  });
});

describe('handoff: native tiles', () => {
  it('flags tiles that were cut at a different size than the grid', () => {
    // 素材是 96px 切的，场景是 16px 的格子：导出时会被重采样成一团糊。
    // 这条检查就是为了让这种"看起来有美术"的产物别混过去。
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream tiles native '));
    // 造一个 96px 的假地形图，场景格子是 32px
    const artDir = join(dir, 'art');
    mkdirSync(join(artDir, layout.kitId, 'tiles'), { recursive: true });
    const big = new PNG({ width: 96, height: 96 });
    big.data.fill(120);
    writeFileSync(join(artDir, layout.kitId, 'tiles', 'ground.png'), PNG.sync.write(big));

    const result = exportGodotScene(layout, join(dir, 'scene'), { flat: true, artDir });
    const check = result.handoff.find((item) => item.id === 'tiles-native');
    expect(check?.pass).toBe(false);
    expect(check?.detail).toContain('ground');
  });

  it('passes when there is no art at all', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream tiles native none '));
    const result = exportGodotScene(layout, dir, { flat: true });
    const check = result.handoff.find((item) => item.id === 'tiles-native');
    expect(check?.pass).toBe(true);
    expect(check?.detail).toContain('色块');
  });
});

describe('tile variants', () => {
  it('turns one art tile into mirrored variants so the floor stops repeating', async () => {
    const { renderTileAtlas } = await import('../src/export/tiles.js');
    const { layout } = buildSceneWithTrace({ ...baseSpec, tileSize: 32 }, kit);

    // 造一张"不对称"的瓦片：左上角亮，镜像之后能看出区别
    const size = 32;
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        const bright = x < size / 4 && y < size / 4 ? 240 : 120;
        data[offset] = bright;
        data[offset + 1] = bright;
        data[offset + 2] = bright;
        data[offset + 3] = 255;
      }
    }

    const atlas = renderTileAtlas(layout, { terrain: { ground: [{ width: size, height: size, data }] } });
    // 一张素材也要出多个变体，否则整张地图就是同一块砖在重复
    expect(atlas.variants.ground).toBeGreaterThanOrEqual(3);

    // 直接读导出的图集：第 0 张左上角亮、右上角暗；第 1 张（左右镜像）反过来
    const atlasPng = PNG.sync.read(atlas.png);
    const px = (index: number, x: number, y: number): number =>
      atlasPng.data[(y * atlasPng.width + index * size + x) * 4] as number;
    expect(px(0, 2, 2)).toBeGreaterThan(200);
    expect(px(0, size - 3, 2)).toBeLessThan(200);
    expect(px(1, size - 3, 2)).toBeGreaterThan(200);
    expect(px(1, 2, 2)).toBeLessThan(200);
  });
});

describe('terrain edges', () => {
  it('shades only the sides the mask asks for', () => {
    const { layout } = buildSceneWithTrace({ ...baseSpec, bounds: { width: 48, height: 44 } }, kit);
    const atlas = renderTileAtlas(layout, {});
    const png = PNG.sync.read(atlas.png);

    // 每个地形按 16 个掩码排版；同一掩码内还有若干变体
    expect(atlas.variants.plaza % 16).toBe(0);
    const perMask = atlas.variants.plaza / 16;
    const px = (tileIndex: number, x: number, y: number): number =>
      png.data[(y * png.width + tileIndex * atlas.tileSize + x) * 4] as number;
    const size = atlas.tileSize;
    const tile = (mask: number): number => atlas.start.plaza + mask * perMask;

    // 掩码 0（四面同地形）不该有暗边
    const plainTop = px(tile(0), 1, 1);
    // 北边压暗：只影响上沿
    expect(px(tile(1), 1, 1)).toBeLessThan(plainTop);
    expect(px(tile(1), 1, size - 2)).toBeCloseTo(px(tile(0), 1, size - 2), -1);
    // 南边压暗：只影响下沿
    expect(px(tile(4), 1, size - 2)).toBeLessThan(px(tile(0), 1, size - 2));
    // 四面都是边界：四个角都比无边界时暗
    expect(px(tile(15), 1, 1)).toBeLessThan(plainTop);
  });

  it('shades roads by the road network, not by the ground under them', async () => {
    const { buildTileLayers } = await import('../src/export/tiles.js');
    const { layout } = buildSceneWithTrace({ ...baseSpec, bounds: { width: 48, height: 44 } }, kit);
    const atlas = renderTileAtlas(layout, {});
    const layers = buildTileLayers(layout, atlas);
    const perMask = atlas.variants.road / 16;
    const masks = layers.roads.map((cell) => Math.floor((cell.atlas - atlas.start.road) / perMask));
    // 整条路全成"四面边界"是最典型的错：路会变成深色梯子。
    // 正确的分布里一定既有 0（路内部）又有非 0（路沿）。
    expect(masks).toContain(0);
    expect(masks.some((mask) => mask !== 0)).toBe(true);
    expect(masks.filter((mask) => mask === 15).length).toBeLessThan(masks.length / 2);
  });
});

describe('tile usability', () => {
  const solid = (rgb: [number, number, number], alpha = 255, size = 32) => {
    const data = new Uint8Array(size * size * 4);
    for (let i = 0; i < size * size; i += 1) {
      data[i * 4] = rgb[0];
      data[i * 4 + 1] = rgb[1];
      data[i * 4 + 2] = rgb[2];
      data[i * 4 + 3] = alpha;
    }
    return { width: size, height: size, data };
  };

  it('rejects the shadow tile that looks like a stone wall', async () => {
    const { inspectTile } = await import('../src/export/tiles.js');
    // 视觉模型把阴影当石墙挑进来的那种：几乎纯黑
    expect(inspectTile(solid([4, 4, 6])).ok).toBe(false);
    expect(inspectTile(solid([4, 4, 6])).reason).toContain('太暗');
    expect(inspectTile(solid([252, 252, 250])).reason).toContain('太亮');
    expect(inspectTile(solid([120, 120, 120], 8)).reason).toContain('透');
    // 正常夯土要过
    expect(inspectTile(solid([168, 133, 92])).ok).toBe(true);
  });

  it('falls back to the palette and says so', async () => {
    const { layout } = buildSceneWithTrace({ ...baseSpec, tileSize: 32 }, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream tile usable '));
    const artDir = join(dir, 'art');
    mkdirSync(join(artDir, layout.kitId, 'tiles'), { recursive: true });
    const black = new PNG({ width: 32, height: 32 });
    black.data.fill(4);
    writeFileSync(join(artDir, layout.kitId, 'tiles', 'wall.png'), PNG.sync.write(black));

    const result = exportGodotScene(layout, join(dir, 'scene'), { flat: true, artDir });
    const check = result.handoff.find((item) => item.id === 'tiles-usable');
    expect(check?.pass).toBe(false);
    expect(check?.detail).toContain('wall');
    // 退回色块：这个地形回到单张（16 掩码 × 1）
    const atlas = renderTileAtlas(layout, {
      terrain: { wall: [{ width: 32, height: 32, data: new Uint8Array(black.data) }] },
    });
    expect(atlas.variants.wall).toBe(16);
  });
});

describe('exported instances', () => {
  it('catches a building that the scene does not actually contain', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    const dir = mkdtempSync(join(tmpdir(), 'gamedream instance drift '));
    const result = exportGodotScene(layout, dir, { flat: true });
    const tscn = readFileSync(join(dir, 'scene.tscn'), 'utf8');

    // 正常导出：每栋都在
    const ok = compareInstances(layout, tscn);
    expect(ok.missing).toEqual([]);
    expect(result.handoff.find((check) => check.id === 'instances-match')?.pass).toBe(true);

    // 删掉一栋的实例，检查必须点出是哪一栋——"场景里少了一栋房"就是这么漏的
    const victim = layout.buildings[0];
    const broken = tscn.replace(
      new RegExp(`\\[node name="[^"]+" parent="Buildings" instance=ExtResource\\("prefab_${victim.prefab}"\\)\\]\\nposition = Vector2\\(${victim.rect.x * layout.tileSize}, ${victim.rect.y * layout.tileSize}\\)`),
      '',
    );
    const drift = compareInstances(layout, broken);
    expect(drift.missing.length).toBe(1);
    expect(drift.missing[0]).toContain(victim.prefab);
  });
});

describe('arena presets', () => {
  const spec = (over: Record<string, unknown>) => ({
    ...baseSpec,
    id: 'arena-preset',
    name: '演武场',
    kind: 'arena' as const,
    kitId: 'sect-arena',
    bounds: { width: 72, height: 64 },
    required: [],
    water: 'none' as const,
    decor: 0.3,
    walls: { enabled: true, thickness: 1, setback: 3 },
    ...over,
  });

  it('twin puts two platforms face to face instead of one centre stage', () => {
    const centre = buildSceneWithTrace(spec({ preset: 'center' }), sectArenaKit);
    const twin = buildSceneWithTrace(spec({ preset: 'twin' }), sectArenaKit);
    expect(centre.layout.lots.filter((lot) => lot.kind === 'plaza')).toHaveLength(1);
    expect(twin.layout.lots.filter((lot) => lot.kind === 'plaza')).toHaveLength(2);
    // 两座台 = 两个战场锚点，外圈只沿两侧排（南北被台占了）
    expect(twin.layout.anchors.filter((anchor) => anchor.kind === 'poi')).toHaveLength(2);
    expect(twin.layout.roads.length).toBeGreaterThan(centre.layout.roads.length);
    expect(twin.validation.pass).toBe(true);
    expect(twin.validation.metrics.entranceCoverage).toBe(1);
  });

  it('never leaves a door covered by a later building', () => {
    // 门是"先摆的楼"定的，后摆的楼如果盖上去，这栋就永远进不去。
    // 修法是摆完就把门口那格占住——这条测试锁住它。
    for (const seed of [3, 5, 7, 11, 17]) {
      for (const preset of ['center', 'twin'] as const) {
        const { layout, validation } = buildSceneWithTrace(spec({ preset, seed }), sectArenaKit);
        const blocked = layout.buildings.filter((building) => layout.buildings.some((other) =>
          other !== building
          && building.entrance[0] >= other.rect.x && building.entrance[0] < other.rect.x + other.rect.w
          && building.entrance[1] >= other.rect.y && building.entrance[1] < other.rect.y + other.rect.h));
        expect(blocked.map((item) => item.id)).toEqual([]);
        expect(validation.metrics.entranceCoverage).toBe(1);
      }
    }
  });
});

describe('arena ring preset', () => {
  const ringSpec = {
    ...baseSpec,
    id: 'arena-ring',
    name: '环形演武场',
    kind: 'arena' as const,
    kitId: 'sect-arena',
    bounds: { width: 76, height: 64 },
    required: [],
    water: 'none' as const,
    decor: 0.3,
    walls: { enabled: true, thickness: 1, setback: 3 },
    preset: 'ring' as const,
  };

  it('wraps the stage in a loop you can run around', () => {
    const { layout, validation } = buildSceneWithTrace(ringSpec, sectArenaKit);
    expect(validation.pass).toBe(true);
    expect(validation.metrics.entranceCoverage).toBe(1);

    // 四条放射 + 四段环 = 8 条路
    expect(layout.roads).toHaveLength(8);
    const ring = layout.roads.filter((road) => road.id.startsWith('ring-'));
    expect(ring).toHaveLength(4);
    // 环是闭合的：四条边首尾相接，围出一圈
    const points = ring.flatMap((road) => road.points);
    const xs = new Set(points.map(([x]) => x));
    const ys = new Set(points.map(([, y]) => y));
    expect(xs.size).toBe(2);
    expect(ys.size).toBe(2);
    // 环在中心台之外：所有环格都不落在广场里
    const plaza = layout.lots.find((lot) => lot.kind === 'plaza');
    for (const [x, y] of points) {
      const inside = x >= plaza!.rect.x && x < plaza!.rect.x + plaza!.rect.w
        && y >= plaza!.rect.y && y < plaza!.rect.y + plaza!.rect.h;
      expect(inside).toBe(false);
    }
  });
});

describe('open ground reads as farmland, not wasteland', () => {
  it('splits large unused plots into field strips with gaps', () => {
    // 现场：`highstreet` 那次失败的主因不是路网，是 1/3 地图铺成一整块纯绿，
    // 读起来像荒地。切成 5 格小块、块间留 1 格缝（露地面色）才有「田」的感觉。
    const spec = {
      ...baseSpec,
      id: 'fields',
      kind: 'village' as const,
      bounds: { width: 120, height: 96 },
      required: [],
      decor: 0.9,
    };
    const { layout } = buildSceneWithTrace(spec, kit);
    const greens = layout.lots.filter((lot) => lot.kind === 'green');
    expect(greens.length).toBeGreaterThan(0);

    // 任何一块绿地都不该还是"一大片"：超出一块田的尺寸就说明没切开
    const huge = greens.filter((lot) => lot.rect.w * lot.rect.h >= 80);
    expect(huge.map((lot) => `${lot.rect.w}x${lot.rect.h}`)).toEqual([]);
    // 而且确实切出了田块（5 格见方的小块），不是把大块改成了别的形状。
    // 面积不足 80 的绿地按规则保留整块，所以这里只数小块数量。
    const strips = greens.filter((lot) => lot.rect.w <= 5 && lot.rect.h <= 5);
    expect(strips.length).toBeGreaterThan(5);
  });
});

describe('prop footprints', () => {
  const overlaps = (
    a: { at: [number, number]; footprint?: [number, number] },
    b: { at: [number, number]; footprint?: [number, number] },
  ): boolean => {
    // 贴图底边贴 (y+1) 格底、向上溢出到 y-1，所以垂直范围是 [y-1, y+h-1]
    const ax = [a.at[0], a.at[0] + (a.footprint?.[0] ?? 1)];
    const ay = [a.at[1] - 1, a.at[1] + (a.footprint?.[1] ?? 1) - 1];
    const bx = [b.at[0], b.at[0] + (b.footprint?.[0] ?? 1)];
    const by = [b.at[1] - 1, b.at[1] + (b.footprint?.[1] ?? 1) - 1];
    return ax[0] < bx[1] && bx[0] < ax[1] && ay[0] < by[1] && by[0] < ay[1];
  };

  it('never stacks two props, because they are drawn 2x2 and spill upward', () => {
    // 现场：树是 2×2 的图、逻辑上只站一格，两棵挨着摆就互相盖住一半，
    // 看上去像画错了。decor 拉满最容易复现。
    const { layout } = buildSceneWithTrace({ ...baseSpec, decor: 0.9 }, kit);
    expect(layout.props.length).toBeGreaterThan(10);
    const stacked: string[] = [];
    for (let i = 0; i < layout.props.length; i += 1) {
      for (let j = i + 1; j < layout.props.length; j += 1) {
        if (overlaps(layout.props[i], layout.props[j])) {
          stacked.push(`${layout.props[i].id}/${layout.props[j].id}`);
        }
      }
    }
    expect(stacked).toEqual([]);
  });

  it('records the footprint so the exporter can align to it', () => {
    const { layout } = buildSceneWithTrace(baseSpec, kit);
    expect(layout.props.length).toBeGreaterThan(0);
    for (const prop of layout.props) expect(prop.footprint).toEqual([2, 2]);
  });

  it('keeps arena props apart too', () => {
    const arenaSpec = {
      ...baseSpec,
      id: 'arena-props',
      kind: 'arena' as const,
      kitId: 'sect-arena',
      bounds: { width: 72, height: 64 },
      required: [],
      water: 'none' as const,
      decor: 0.9,
      walls: { enabled: true, thickness: 1, setback: 3 },
    };
    const { layout } = buildSceneWithTrace(arenaSpec, sectArenaKit);
    const stacked: string[] = [];
    for (let i = 0; i < layout.props.length; i += 1) {
      for (let j = i + 1; j < layout.props.length; j += 1) {
        if (overlaps(layout.props[i], layout.props[j])) {
          stacked.push(`${layout.props[i].id}/${layout.props[j].id}`);
        }
      }
    }
    expect(stacked).toEqual([]);
  });
});

describe('settlement presets', () => {
  const town = (over: Record<string, unknown> = {}) => ({
    ...baseSpec,
    id: 'town-preset',
    kind: 'village' as const,
    bounds: { width: 108, height: 90 },
    required: [],
    decor: 0.5,
    ...over,
  });

  it('highstreet keeps one main road and no side streets', () => {
    // 骨架的差别必须是结构性的：grid 有十字主路 + 次级街网，highstreet 只有一条。
    const grid = buildSceneWithTrace(town({ preset: 'grid' }), kit);
    const street = buildSceneWithTrace(town({ preset: 'highstreet' }), kit);

    expect(grid.layout.roads.filter((road) => road.kind === 'main')).toHaveLength(2);
    expect(street.layout.roads.filter((road) => road.kind === 'main')).toHaveLength(1);
    // 次级纵街是 grid 才有的：有它才叫街网
    expect(grid.layout.roads.some((road) => road.id.startsWith('street-v-'))).toBe(true);
    expect(street.layout.roads.some((road) => road.id.startsWith('street-v-'))).toBe(false);
    // 横巷还在（两格宽），否则两侧街区进不去
    expect(street.layout.roads.some((road) => road.id === 'lane-cross')).toBe(true);
  });

  it('highstreet trades buildings for farmland, and both still pass', () => {
    const grid = buildSceneWithTrace(town({ preset: 'grid' }), kit);
    const street = buildSceneWithTrace(town({ preset: 'highstreet' }), kit);
    expect(grid.validation.pass).toBe(true);
    expect(street.validation.pass).toBe(true);
    // 一条街装不下同样多的房子，差出去的面积必须变成田，而不是"没画完"
    expect(street.layout.buildings.length).toBeLessThan(grid.layout.buildings.length);
    const greens = (result: typeof grid): number =>
      result.layout.lots.filter((lot) => lot.kind === 'green').length;
    expect(greens(street)).toBeGreaterThan(greens(grid));
    // 田要被切成小块（见 fieldCells），不是几块大绿毯
    const big = street.layout.lots.filter((lot) => lot.kind === 'green' && lot.rect.w * lot.rect.h >= 80);
    expect(big.map((lot) => `${lot.rect.w}x${lot.rect.h}`)).toEqual([]);
  });
});
