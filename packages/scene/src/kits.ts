import type { Kit } from './schema.js';

/**
 * 内置村落套件。与 kits/village-euro.json 保持一致（有测试比对），
 * 这样运行时（CLI / Studio）不必依赖仓库里的文件路径。
 */
export const villageEuroKit: Kit = {
  id: 'village-euro',
  name: '欧式村落基础套件',
  style: 'medieval-european',
  palette: {
    ground: '#d9d2bf',
    road: '#b3a68d',
    plaza: '#cdc3a8',
    water: '#8fb8cc',
    green: '#a8c08a',
    sand: '#e6d9b4',
    rock: '#726a5c',
    wall: '#8b7f68',
  },
  prefabs: [
    {
      id: 'house-small',
      role: 'house',
      footprint: { minWidth: 5, maxWidth: 7, minHeight: 5, maxHeight: 6 },
      weight: 5,
      color: '#d9a15b',
      roof: 'gable',
      mainRoad: false,
      nodes: [],
      interactions: [],
    },
    {
      id: 'house-long',
      role: 'house',
      footprint: { minWidth: 8, maxWidth: 11, minHeight: 5, maxHeight: 6 },
      weight: 2,
      color: '#c98f4f',
      roof: 'hip',
      mainRoad: false,
      nodes: [],
      interactions: [],
    },
    {
      id: 'smithy',
      role: 'workshop',
      footprint: { minWidth: 6, maxWidth: 8, minHeight: 6, maxHeight: 7 },
      weight: 1,
      color: '#8f6b4a',
      roof: 'gable',
      mainRoad: false,
      // 铁匠铺的火光：跟着正门走，白天也看得出这里是作坊
      nodes: [
        { type: 'light', name: 'ForgeGlow', at: [0.5, 0.5], props: { anchor: 'entrance', color: '#ff9b57', energy: 1.3, radius: 2.6 } },
      ],
      interactions: [{ kind: 'craft', radius: 1 }],
    },
    {
      id: 'tavern',
      role: 'shop',
      footprint: { minWidth: 8, maxWidth: 10, minHeight: 6, maxHeight: 8 },
      weight: 1.5,
      color: '#b5793f',
      roof: 'hip',
      mainRoad: false,
      // 酒馆：门口一盏灯 + 一块招牌位（招牌的图还没做，先留 Marker）
      nodes: [
        { type: 'light', name: 'DoorLamp', at: [0.5, 0.9], props: { anchor: 'entrance', color: '#ffcf8a', energy: 1.2, radius: 3.2, shadow: true } },
        { type: 'marker', name: 'SignBoard', at: [0.5, 0.5], props: {} },
      ],
      interactions: [{ kind: 'rest', radius: 1 }, { kind: 'shop', radius: 1.5 }],
    },
    {
      id: 'chapel',
      role: 'civic',
      footprint: { minWidth: 9, maxWidth: 12, minHeight: 10, maxHeight: 12 },
      weight: 1,
      color: '#cbbfae',
      roof: 'gable',
      mainRoad: true,
      nodes: [
        { type: 'marker', name: 'ShrinePoint', at: [0.5, 0.5], props: {} },
      ],
      interactions: [{ kind: 'worship', radius: 1 }],
    },
    {
      id: 'market-hall',
      role: 'civic',
      footprint: { minWidth: 10, maxWidth: 13, minHeight: 7, maxHeight: 9 },
      weight: 0.8,
      color: '#b99b6b',
      roof: 'flat',
      mainRoad: true,
      // 集市大厅门口摆摊的区域：交给玩法去判定"能不能交易"
      nodes: [
        { type: 'area', name: 'MarketStall', at: [0.5, 1], props: { anchor: 'entrance', width: 3, height: 2 } },
      ],
      interactions: [{ kind: 'trade', radius: 2 }],
    },
    {
      id: 'dock-house',
      role: 'dock',
      footprint: { minWidth: 6, maxWidth: 8, minHeight: 5, maxHeight: 6 },
      weight: 0.6,
      color: '#8b7355',
      roof: 'flat',
      mainRoad: false,
      nodes: [
        { type: 'light', name: 'QuayLamp', at: [0.5, 0.9], props: { anchor: 'entrance', color: '#ffd9a0', energy: 1, radius: 2.8 } },
      ],
      interactions: [{ kind: 'fish', radius: 1 }],
    },
  ],
};

/**
 * 中式古镇套件。
 *
 * 几何（footprint / 权重 / 临街要求）与欧式完全一致：建筑还是酒馆、集市、教堂这些角色，
 * 换的是画风与配色。素材来自外部素材库，**由项目 agent 用视觉模型挑**
 * （`dream scene assets terrain` / `assets apply`），仓库里不存任何写死的图集坐标。
 * 所以这个套件在**没有导入素材时也能跑**——只是退回程序生成的色块。
 */
export const villageCnKit: Kit = {
  ...villageEuroKit,
  id: 'village-cn',
  name: '中式古镇套件',
  style: 'chinese-ancient',
  palette: {
    // 与导入的瓦片同色系：土黄底、青砖路、黛瓦
    ground: '#8a5a3b',
    road: '#d9cfa8',
    plaza: '#e3d9bb',
    water: '#5c8fa8',
    green: '#6f9a4a',
    sand: '#dccfae',
    rock: '#6f675c',
    wall: '#8d8578',
  },
};

/**
 * 宗门演武场套件。
 *
 * 和上面两套的区别不是配色，而是**角色换了一茬**：不做买卖街区，做一块能打的场子。
 * 演武台（civic）在中心、山门（landmark）贴着主轴、弟子居所（house）围在外圈、
 * 兵器架（workshop）散在台边、丹药房（shop）只留一间。
 *
 * 为什么必须是另一套 kit：光换调色板的话，"演武场"仍然会被摆成一条商业街——
 * 求解器按 prefab 的角色决定贴街还是落地，角色不对，布局就不可能对。
 */
export const sectArenaKit: Kit = {
  id: 'sect-arena',
  name: '宗门演武场套件',
  style: 'xianxia-sect',
  palette: {
    // 夯土地面、青石甬道、石台——和"演武场"这个题材对得上，而不是村镇的土黄+瓦色
    ground: '#a8855c',
    road: '#8f97a0',
    plaza: '#b6afa2',
    water: '#5f7f8c',
    green: '#6d7f45',
    sand: '#c9bb98',
    rock: '#6b665f',
    wall: '#7c7568',
  },
  prefabs: [
    {
      id: 'spar-platform',
      // 演武台是这块地的中心：civic 角色让求解器把它当公共建筑摆，而不是街边一间铺子
      role: 'civic',
      footprint: { minWidth: 9, maxWidth: 13, minHeight: 8, maxHeight: 10 },
      weight: 3,
      color: '#b8b0a0',
      roof: 'flat',
      mainRoad: false,
      nodes: [],
      interactions: [{ kind: 'spar', radius: 2 }],
    },
    {
      id: 'viewing-hall',
      role: 'civic',
      footprint: { minWidth: 7, maxWidth: 9, minHeight: 6, maxHeight: 7 },
      weight: 2,
      color: '#a3593f',
      roof: 'gable',
      mainRoad: true,
      nodes: [
        { type: 'light', name: 'HallLantern', at: [0.5, 0.5], props: { anchor: 'entrance', color: '#ffc98a', energy: 1.2, radius: 2.6 } },
      ],
      interactions: [{ kind: 'watch', radius: 1.5 }],
    },
    {
      id: 'gate-tower',
      // 山门要在大路上： landmark 会被优先放到主街口
      role: 'landmark',
      footprint: { minWidth: 6, maxWidth: 8, minHeight: 4, maxHeight: 5 },
      weight: 1,
      color: '#8a4232',
      roof: 'hip',
      mainRoad: true,
      nodes: [],
      interactions: [],
    },
    {
      id: 'disciple-hut',
      role: 'house',
      footprint: { minWidth: 4, maxWidth: 6, minHeight: 4, maxHeight: 5 },
      weight: 6,
      color: '#8e6a4a',
      roof: 'gable',
      mainRoad: false,
      nodes: [],
      interactions: [{ kind: 'rest', radius: 1 }],
    },
    {
      id: 'weapon-rack',
      role: 'workshop',
      footprint: { minWidth: 3, maxWidth: 4, minHeight: 3, maxHeight: 4 },
      weight: 3,
      color: '#6f6a5e',
      roof: 'flat',
      mainRoad: false,
      nodes: [],
      interactions: [{ kind: 'arm', radius: 1 }],
    },
    {
      id: 'elixir-pavilion',
      role: 'shop',
      footprint: { minWidth: 4, maxWidth: 5, minHeight: 4, maxHeight: 5 },
      weight: 1.2,
      color: '#7a5a63',
      roof: 'gable',
      mainRoad: false,
      nodes: [],
      interactions: [{ kind: 'trade', radius: 1 }],
    },
  ],
};

export const builtinKits: Kit[] = [villageEuroKit, villageCnKit, sectArenaKit];

export function findBuiltinKit(id: string): Kit | undefined {
  return builtinKits.find((kit) => kit.id === id);
}

/**
 * 按描述挑套件。
 *
 * 为什么不让模型挑：套件要在**跑模型之前**定下来——提示词里要带上 prefab 列表，
 * 模型只能在这个列表里选。所以这一层只能是关键词。
 * 猜错的代价很小（重新点一次换个套件），猜对的收益是"演武场"不会拿村落套件去摆。
 */
const KIT_KEYWORDS: Array<{ kitId: string; words: string[] }> = [
  {
    kitId: 'sect-arena',
    words: [
      '演武', '比武', '擂台', '校场', '武场', '试炼', '斗法', '道场', '决斗', '宗门', '山门',
      'arena', 'duel', 'training ground', 'sparring', 'boss', 'ring',
    ],
  },
  {
    kitId: 'village-cn',
    words: ['中式', '古镇', '江南', '青瓦', '水乡', '客栈', '茶楼', 'chinese', 'jiangnan', 'ancient town'],
  },
];

export function pickKitForPrompt(prompt: string): Kit | undefined {
  const text = prompt.toLowerCase();
  for (const entry of KIT_KEYWORDS) {
    if (entry.words.some((word) => text.includes(word.toLowerCase()))) {
      const kit = findBuiltinKit(entry.kitId);
      if (kit) return kit;
    }
  }
  return undefined;
}

/** 场景类型与套件的天然搭配：演武场只该配带台子的套件。 */
export function defaultKitForKind(kind: string): Kit {
  return kind === 'arena' ? sectArenaKit : villageEuroKit;
}
