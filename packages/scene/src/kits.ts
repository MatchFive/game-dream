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

export const builtinKits: Kit[] = [villageEuroKit, villageCnKit];

export function findBuiltinKit(id: string): Kit | undefined {
  return builtinKits.find((kit) => kit.id === id);
}
