import { z } from 'zod';

const point = z.tuple([z.number().int(), z.number().int()]);

const rect = z.object({
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
});

/**
 * 场景需求（人的语言 + 硬约束），是布局求解器的输入。
 * 与引擎无关：同一份 spec 可以导出到 Godot 或 Unity。
 */
export const sceneSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /**
   * village/town/city/camp 走聚落求解器（地块临街、建筑连排）；
   * arena 是"一块能打的空地 + 四条甬道 + 一圈边界"，走 layout-arena。
   */
  kind: z.enum(['village', 'town', 'city', 'camp', 'arena']),
  /**
   * 布局原型。按 `kind` 分成两组，用错组的值会被求解器忽略：
   *
   * 演武场（`kind=arena`）：
   * - center：中心一块台，四条甬道通到台前（默认）
   * - twin：南北两座台对峙，一条主甬道贯穿，东西两侧排建筑
   * - ring：中心台外面套一圈环形甬道，跑圈/风筝打法的场地
   *
   * 聚落（village/town/city/camp）：
   * - grid：十字主路 + 次级街网（默认，即原来的行为）
   * - highstreet：只有一条贯穿主街，两侧铺开，后面全是田
   *
   * 为什么要它：光靠 seed 只能换"摆法"，换不了"结构"。地编要的是几种**好用的骨架**，
   * 而不是同一个骨架的一百种抖动。
   */
  preset: z.enum(['center', 'twin', 'ring', 'grid', 'highstreet']).default('center'),
  kitId: z.string().min(1),
  seed: z.number().int().nonnegative(),
  tileSize: z.number().int().min(8).max(128).default(32),
  /** 以格子为单位的地图尺寸 */
  bounds: z.object({
    width: z.number().int().min(24).max(512),
    height: z.number().int().min(24).max(512),
  }),
  /** 需要出现的功能建筑；求解器保证每种至少一个（放得下时） */
  required: z.array(z.string().min(1)).default([]),
  /** 额外氛围道具密度 0–1，越大越密 */
  decor: z.number().min(0).max(1).default(0.4),
  /** 水域：river/pond 在地图中间，coast 沿一条边铺开海面 */
  water: z.enum(['none', 'pond', 'river', 'coast']).default('none'),
  /**
   * 地形贴图换皮：`{ "ground": "sand" }` 表示这张图的夯土地面改用 sand.png。
   *
   * 为什么需要它：同一套 kit 的所有场景共用一套贴图，五张"不同"的图只有布局不同，
   * 进去看就是同一块地换了个地名——这正是"只看到颜色变化"的来源。换皮让每个场景
   * 有自己的地表材质（草地 / 沙地 / 岩石 / 石板），而不用为每张图画一套新 kit。
   */
  terrain: z.record(z.string(), z.string()).default({}),
  /**
   * 路网尺度。
   *
   * 这是"这是条什么街"最直接的表达：主干道 4 格能过马车，2 格只能过人；
   * spacing 越小，街区越碎、巷子越密——窄街老城和平坦新村是同一套代码的两种参数。
   */
  roads: z
    .object({
      /** 主干道宽度（格） */
      mainWidth: z.number().int().min(2).max(7).default(4),
      /** 次级街道宽度（格） */
      streetWidth: z.number().int().min(1).max(4).default(2),
      /**
       * 次级街道间距（格）；越小路网越密。
       * 下限 13 不是随手定的：街区净宽 = spacing - 1(街) - 2(退线)，
       * 一栋房子最窄 5 格，要排得下两栋才成"街"，所以 spacing ≥ 13。
       * 再密的"窄街"应该靠收窄 mainWidth/streetWidth 表达，而不是把街区切碎。
       */
      spacing: z.number().int().min(13).max(40).default(18),
    })
    .default({}),
  /**
   * 城墙：沿建成区外圈一圈墙，主干道穿过的地方自动留门洞。
   * 墙不是装饰——它会挡路，所以门洞位置由路网决定，城区依然连通。
   */
  walls: z
    .object({
      enabled: z.boolean().default(false),
      /** 墙体厚度（格） */
      thickness: z.number().int().min(1).max(2).default(1),
      /** 城墙离最外侧建筑的最小距离（格），留出临墙那一排房子的位置 */
      setback: z.number().int().min(1).max(8).default(3),
    })
    .default({}),
  /**
   * 高程：从 from 那一侧向内每 step 格抬一级，级间是崖（不可通行），
   * 路穿过崖的地方变成坡道。levels=0 即平地。
   */
  elevation: z
    .object({
      /** 抬几级（0 = 平地） */
      levels: z.number().int().min(0).max(3).default(0),
      /** 每级进深（格） */
      step: z.number().int().min(5).max(40).default(12),
      /** 高地在哪一侧 */
      from: z.enum(['north', 'east', 'south', 'west']).default('north'),
    })
    .default({}),
  /**
   * 需求里这份 format 表达不了的部分（泉眼、矿坑、沼泽、雪原…）。
   *
   * 不判失败——求解器没有这些能力不是模型的错；但必须显式写出来，
   * 否则"沿海崖顶"被悄悄做成一条河，数据里永远发现不了。
   * 城墙/海岸/高程现在能做了，再写进 unmet 就是谎报。
   */
  unmet: z.array(z.string().min(1)).default([]),
  notes: z.string().optional(),
});

export type SceneSpec = z.infer<typeof sceneSpecSchema>;

/**
 * prefab 里的附加节点：灯光、交互区、路点。
 *
 * 位置用**比例**（0–1）而不是格子：同一个 `tavern` 会用在 8×6 和 10×8 的地块上，
 * 灯要落在这两种尺寸的门口，只能按 footprint 的比例算。比例位置在导出时乘上实例尺寸。
 */
export const prefabNodeSchema = z.object({
  type: z.enum(['marker', 'light', 'area']),
  name: z.string().min(1),
  /** 相对 footprint 左上角的位置，0–1 */
  at: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
  /**
   * 引擎相关参数。导出器只认它认识的键，其余原样写成属性：
   * light: color(hex) / energy / scale(×tileSize) / shadow(bool)
   * area:  width / height（格）
   */
  props: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
});

/**
 * kit 侧的交互声明：这个 prefab 能做什么。
 *
 * 语义写在 kit 里（酒馆能休息、集市能交易），位置交给求解器（跟着建筑正门），
 * 导出成 Area2D + 元数据。这样"场景里有没有能交易的地方"是数据，不是注释。
 */
export const prefabInteractionSchema = z.object({
  /** 交互类型，游戏侧按它分派：shop / rest / trade / worship / craft / fish … */
  kind: z.string().min(1),
  /** 交互区边长（格），默认 1 */
  radius: z.number().min(0.5).max(6).default(1),
});

export const prefabSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['house', 'shop', 'workshop', 'civic', 'landmark', 'dock']),
  /** 占地（格），求解器可在 min..max 之间选 */
  footprint: z.object({
    minWidth: z.number().int().min(3),
    maxWidth: z.number().int().min(3),
    minHeight: z.number().int().min(3),
    maxHeight: z.number().int().min(3),
  }),
  /** 抽取权重 */
  weight: z.number().positive().default(1),
  /** 视觉：俯视填充色与描边色，渲染与风格校验都用它 */
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  roof: z.enum(['flat', 'gable', 'hip']).default('gable'),
  /** 是否必须贴主干道（市政、地标） */
  mainRoad: z.boolean().default(false),
  /** 挂在 prefab 上的节点：门口一盏灯、一块交互区、一个路点 */
  nodes: z.array(prefabNodeSchema).default([]),
  /** 语义交互点：这栋房子能做什么 */
  interactions: z.array(prefabInteractionSchema).default([]),
});

export const kitSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** 风格标签，导出到引擎时映射材质/预制体集合 */
  style: z.string().min(1),
  palette: z.object({
    ground: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    road: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    plaza: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    water: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    green: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    /** 岸线沙滩；不给就按 ground 提亮 */
    sand: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    /** 崖壁；不给就按 ground 压暗 */
    rock: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    /** 墙体；不给就按 road 压暗 */
    wall: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
  prefabs: z.array(prefabSchema).min(1),
});

export type Prefab = z.infer<typeof prefabSchema>;
export type PrefabNode = z.infer<typeof prefabNodeSchema>;
export type Kit = z.infer<typeof kitSchema>;

export const roadSchema = z.object({
  id: z.string(),
  kind: z.enum(['main', 'street', 'alley']),
  width: z.number().int().positive(),
  points: z.array(point).min(2),
});

export const lotSchema = z.object({
  id: z.string(),
  kind: z.enum(['buildable', 'plaza', 'green', 'water']),
  rect,
});

export const buildingSchema = z.object({
  id: z.string(),
  prefab: z.string(),
  role: z.string(),
  rect,
  /** 0=北 1=东 2=南 3=西，正门朝向 */
  facing: z.number().int().min(0).max(3),
  /**
   * 摆放方式，用于数据集的形态统计：
   * street-wall 贴街连排 / courtyard 带院落 / standalone 独立落地
   */
  typology: z.enum(['street-wall', 'courtyard', 'standalone']).optional(),
  entrance: point,
  color: z.string(),
  roof: z.string(),
  floors: z.number().int().min(1).max(4),
  /** 所在台阶：0 = 最低一级，用于渲染阴影与导出叠放顺序 */
  elevation: z.number().int().min(0).max(4).default(0),
  /**
   * 临街性质，楼层数的依据（主街高、背街低）。
   * 记下来是为了可追溯：看一行数据就知道这栋楼为什么是四层。
   */
  band: z.enum(['main', 'street', 'back', 'yard', 'outskirt']).default('street'),
});

export const propSchema = z.object({
  id: z.string(),
  type: z.enum(['tree', 'well', 'lamp', 'crate', 'sign', 'dock', 'flower']),
  at: point,
  /**
   * 视觉占地（格）。贴图是 2×2 格，逻辑上只站一格——两个道具贴在一起时
   * 树冠/屋檐会互相盖住。求解器按这个尺寸避让，导出器按它对齐底边。
   */
  footprint: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
});

/** 求解出来的交互点：进门就能触发的那一格。 */
export const interactionSchema = z.object({
  id: z.string(),
  kind: z.string(),
  /** 属于哪栋建筑（一栋房子可以有多个交互） */
  building: z.string(),
  /** 触发位置（格），就是正门前那一格 */
  at: point,
  /** 交互区边长（格） */
  radius: z.number(),
  label: z.string().optional(),
});

export const anchorSchema = z.object({
  id: z.string(),
  kind: z.enum(['spawn', 'exit', 'poi']),
  at: point,
  label: z.string().optional(),
});

/** 城墙上一段连续墙体（门洞已从这些矩形里扣掉）。 */
export const wallSchema = z.object({
  id: z.string(),
  rect,
});

/** 门洞：城墙被路切开的位置，导出成可通行的缺口 + 门框。 */
export const gateSchema = z.object({
  id: z.string(),
  /** 门洞中点（格） */
  at: point,
  /** 门洞宽度（格），等于穿过的路宽 */
  width: z.number().int().positive(),
  /** 门洞朝向：0=北 1=东 2=南 3=西，指墙的走向 */
  facing: z.number().int().min(0).max(3),
});

/**
 * 一级台阶：从 from 那侧数第 level 级（0 = 最低）。
 * 只记带的范围，具体高差由 cliffs 表达。
 */
export const terraceSchema = z.object({
  level: z.number().int().min(0),
  rect,
});

/** 求解后的场景：引擎无关的完整布局，可直接导出或渲染。 */
export const sceneLayoutSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  kitId: z.string(),
  style: z.string(),
  seed: z.number().int(),
  tileSize: z.number().int(),
  bounds: z.object({ width: z.number().int(), height: z.number().int() }),
  palette: kitSchema.shape.palette,
  /** 地形换皮：terrain → 素材目录里另一张瓦片的名字（见 SceneSpec.terrain） */
  terrain: z.record(z.string(), z.string()).default({}),
  roads: z.array(roadSchema),
  lots: z.array(lotSchema),
  buildings: z.array(buildingSchema),
  props: z.array(propSchema),
  anchors: z.array(anchorSchema),
  /** 场景里能碰的地方：导出成 Area2D，游戏按 kind 分派 */
  interactions: z.array(interactionSchema).default([]),
  /** 城墙段与门洞；没开城墙时为空 */
  walls: z.array(wallSchema).default([]),
  gates: z.array(gateSchema).default([]),
  /** 崖壁（不可通行）与坡道（崖上的路口） */
  cliffs: z.array(wallSchema).default([]),
  ramps: z.array(wallSchema).default([]),
  terraces: z.array(terraceSchema).default([]),
  /** 海在哪个边（0=北 1=东 2=南 3=西）；内陆地图为 null */
  coastSide: z.number().int().min(0).max(3).nullable().default(null),
});

export type SceneLayout = z.infer<typeof sceneLayoutSchema>;
export type Road = z.infer<typeof roadSchema>;
export type Lot = z.infer<typeof lotSchema>;
export type Building = z.infer<typeof buildingSchema>;
export type SceneProp = z.infer<typeof propSchema>;
export type Anchor = z.infer<typeof anchorSchema>;
export type Interaction = z.infer<typeof interactionSchema>;
export type PrefabInteraction = z.infer<typeof prefabInteractionSchema>;
export type WallSegment = z.infer<typeof wallSchema>;
export type Gate = z.infer<typeof gateSchema>;
export type Terrace = z.infer<typeof terraceSchema>;
export type Rect = z.infer<typeof rect>;

export function parseSceneSpec(input: unknown): SceneSpec {
  return sceneSpecSchema.parse(input);
}

export function parseKit(input: unknown): Kit {
  return kitSchema.parse(input);
}

export function parseSceneLayout(input: unknown): SceneLayout {
  return sceneLayoutSchema.parse(input);
}
