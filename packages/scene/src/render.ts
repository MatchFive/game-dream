import type { SceneLayout } from './schema.js';

const shade = (hex: string, amount: number): string => {
  const value = hex.replace('#', '');
  const channel = (offset: number): number => {
    const raw = Number.parseInt(value.slice(offset, offset + 2), 16);
    return Math.max(0, Math.min(255, Math.round(raw * (1 - amount))));
  };
  return `#${[0, 2, 4].map((offset) => channel(offset).toString(16).padStart(2, '0')).join('')}`;
};

/**
 * 俯视图 SVG：用于人眼评审"好不好看"，也方便把 badcase 直接贴进数据集。
 * 只表达结构与比例，不追求美术效果。
 */
export function renderSceneSvg(
  layout: SceneLayout,
  options: {
    art?: Map<string, Buffer>;
    artUrl?: (prefab: string) => string | undefined;
    artSize?: (prefab: string) => { width: number; height: number } | undefined;
    /** 与 Godot 导出保持一致：tile 铺满，billboard 底边对齐并向上溢出 */
    artStyle?: 'tile' | 'billboard';
    /**
     * 地形贴图（`<kit>/tiles/<terrain>.png`）。给了就铺贴图，没给退回色块。
     *
     * 之前预览只有色块：同一条导出管线在 Godot 里是砖石草地，页面上是一张
     * 纯色卡——看起来像"没用素材"，其实素材只进了导出、没进预览。
     */
    tileUrl?: (terrain: string) => string | undefined;
    tileArt?: Map<string, Buffer>;
    /** 道具贴图（`<kit>/props/<kind>.png`，透明底），没有就画程序图标 */
    propUrl?: (kind: string) => string | undefined;
    propArt?: Map<string, Buffer>;
  } = {},
): string {
  const t = 12;
  const width = layout.bounds.width * t;
  const height = layout.bounds.height * t;
  const parts: string[] = [];
  const defs: string[] = [];

  /** 一种地形怎么填：有贴图就用 pattern，否则用调色板颜色 */
  const TILE_KINDS = ['ground', 'green', 'road', 'plaza', 'water', 'sand', 'rock', 'wall'];
  const tileFill = (kind: string, fallback: string): string => {
    if (!TILE_KINDS.includes(kind)) return fallback;
    // 这张图换过皮就用换成的那张（terrainground→sand），预览和导出一致
    const source = layout.terrain?.[kind] ?? kind;
    const link = options.tileUrl?.(source);
    const raw = options.tileArt?.get(source);
    const href = link ?? (raw ? `data:image/png;base64,${raw.toString('base64')}` : undefined);
    if (!href) return fallback;
    defs.push(
      `<pattern id="tf-${kind}" width="${t}" height="${t}" patternUnits="userSpaceOnUse">`
      + `<image href="${href}" width="${t}" height="${t}" preserveAspectRatio="none" style="image-rendering:pixelated"/>`
      + '</pattern>',
    );
    return `url(#tf-${kind})`;
  };

  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);

  const groundFill = tileFill('ground', layout.palette.ground);
  parts.push(`<rect width="${width}" height="${height}" fill="${groundFill}"/>`);

  for (const lot of layout.lots) {
    const base = lot.kind === 'plaza'
      ? layout.palette.plaza
      : lot.kind === 'green'
        ? layout.palette.green
        : lot.kind === 'water'
          ? layout.palette.water
          : null;
    if (!base) continue;
    parts.push(
      `<rect x="${lot.rect.x * t}" y="${lot.rect.y * t}" width="${lot.rect.w * t}" height="${lot.rect.h * t}" fill="${tileFill(lot.kind, base)}"/>`,
    );
    // 水面：压一层水色 + 描一圈岸线。
    // 生成出来的水贴图是平滑渐变，铺到 12px 的格子上等于一块亮色矩形；
    // 不压色、不描边，它在俯视图里就像地上摆了张绿纸。
    if (lot.kind === 'water') {
      parts.push(
        // 压到 0.5：生成的水贴图偏亮，不把它拉到调色板的深度，一池水会比整张图亮一档
        `<rect x="${lot.rect.x * t}" y="${lot.rect.y * t}" width="${lot.rect.w * t}" height="${lot.rect.h * t}" fill="${layout.palette.water}" opacity="0.5"/>`,
        `<rect x="${lot.rect.x * t + 1}" y="${lot.rect.y * t + 1}" width="${lot.rect.w * t - 2}" height="${lot.rect.h * t - 2}" fill="none" stroke="${shade(layout.palette.water, 0.5)}" stroke-width="2" opacity="0.8"/>`,
      );
    }
  }

  // 崖壁：深色横带 + 顶部一道亮边。俯视图里没有真实高差，只能靠"边缘光"表达。
  const rock = tileFill('rock', shade(layout.palette.ground, 0.45));
  for (const cliff of layout.cliffs) {
    const isHorizontal = cliff.rect.w >= cliff.rect.h;
    parts.push(
      `<rect x="${cliff.rect.x * t}" y="${cliff.rect.y * t}" width="${cliff.rect.w * t}" height="${cliff.rect.h * t}" fill="${rock}"/>`,
    );
    parts.push(
      isHorizontal
        ? `<line x1="${cliff.rect.x * t}" y1="${cliff.rect.y * t + 1}" x2="${(cliff.rect.x + cliff.rect.w) * t}" y2="${cliff.rect.y * t + 1}" stroke="${shade(layout.palette.ground, 0.05)}" stroke-width="2" opacity="0.7"/>`
        : `<line x1="${cliff.rect.x * t + 1}" y1="${cliff.rect.y * t}" x2="${cliff.rect.x * t + 1}" y2="${(cliff.rect.y + cliff.rect.h) * t}" stroke="${shade(layout.palette.ground, 0.05)}" stroke-width="2" opacity="0.7"/>`,
    );
  }

  for (const road of layout.roads) {
    // 折线坐标是"带宽中心格"，而笔触是绕中心画的：要盖住的格子是
    // [p - floor((w-1)/2), +w)，所以中心要往正方向挪 w/2 - floor((w-1)/2) 个格。
    // 只挪宽度那一轴——挪长度那轴会让路整条平移、端头空出一格。
    const shift = road.width / 2 - Math.floor((road.width - 1) / 2);
    const vertical = road.points.every(([x]) => x === road.points[0][0]);
    const points = road.points
      .map(([x, y]) => `${vertical ? (x + shift) * t : x * t},${vertical ? y * t : (y + shift) * t}`)
      .join(' ');
    // 巷道用平头：圆头会朝两端多画半条路，看起来像戳进邻居家
    const cap = road.kind === 'alley' ? 'butt' : 'round';
    const roadFill = tileFill('road', layout.palette.road);
    parts.push(
      `<polyline points="${points}" fill="none" stroke="${roadFill}" stroke-width="${road.width * t}" stroke-linecap="${cap}" stroke-linejoin="round"/>`,
    );
    // 铺了真石板就不用再画虚线：虚线是"这是条路"的示意图，素材自己会说
    if (road.kind === 'alley' || roadFill.startsWith('url(')) continue;
    parts.push(
      `<polyline points="${points}" fill="none" stroke="${shade(layout.palette.road, 0.25)}" stroke-width="${Math.max(1, t / 4)}" stroke-dasharray="${t} ${t * 1.4}" opacity="0.5"/>`,
    );
  }

  // 城墙：砌块色 + 深描边；门洞本来就是缺口，不用额外画
  const wallColor = tileFill('wall', shade(layout.palette.road, 0.42));
  for (const segment of layout.walls) {
    parts.push(
      `<rect x="${segment.rect.x * t}" y="${segment.rect.y * t}" width="${segment.rect.w * t}" height="${segment.rect.h * t}" fill="${wallColor}" stroke="${shade(layout.palette.road, 0.6)}" stroke-width="1"/>`,
    );
  }
  for (const gate of layout.gates) {
    const cx = gate.at[0] * t + t / 2;
    const cy = gate.at[1] * t + t / 2;
    parts.push(
      `<rect x="${cx - (gate.width * t) / 2}" y="${cy - t * 0.18}" width="${gate.width * t}" height="${t * 0.36}" fill="${layout.palette.road}" opacity="0.9"/>`,
    );
  }

  for (const building of layout.buildings) {
    const x = building.rect.x * t;
    const y = building.rect.y * t;
    const w = building.rect.w * t;
    const h = building.rect.h * t;
    const roofShade = shade(building.color, 0.22);
    const inner = Math.max(2, Math.min(w, h) * 0.12);
    // 高度只可能在平面图里靠"影子"表达：楼层越高、台阶越高，影子越长。
    // 这是俯视预览里唯一的立体线索，缺了它整张图就是一张色块表。
    const height = building.elevation * 2 + (building.floors - 1) * 1.6;
    if (height > 0) {
      const drop = Math.min(7, height);
      parts.push(
        `<rect x="${(x + drop).toFixed(2)}" y="${(y + drop).toFixed(2)}" width="${w}" height="${h}" fill="#000000" opacity="${Math.min(0.16, 0.035 * height).toFixed(3)}"/>`,
      );
    }
    const art = options.art?.get(building.prefab);
    const artLink = options.artUrl?.(building.prefab);
    if (art || artLink) {
      // 有素材就铺贴图：优先用 URL（可缓存、SVG 不会膨胀），否则内嵌 data-uri
      const href = artLink ?? `data:image/png;base64,${(art as Buffer).toString('base64')}`;
      if (options.artStyle === 'billboard') {
        const size = options.artSize?.(building.prefab);
        const scale = size ? w / size.width : 1;
        const drawH = size ? size.height * scale : h;
        // 底边落在 footprint 底边，向上溢出
        parts.push(
          `<image x="${x}" y="${(y + h - drawH).toFixed(2)}" width="${w}" height="${drawH.toFixed(2)}" href="${href}" preserveAspectRatio="none"/>`,
        );
        parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${roofShade}" stroke-width="0.5" stroke-dasharray="2 2" opacity="0.35"/>`);
      } else {
        parts.push(`<image x="${x}" y="${y}" width="${w}" height="${h}" href="${href}" preserveAspectRatio="none"/>`);
      }
      parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${roofShade}" stroke-width="0.6" opacity="0.5"/>`);
      const [ex, ey] = building.entrance;
      parts.push(
        `<rect x="${ex * t + t * 0.28}" y="${ey * t + t * 0.28}" width="${t * 0.44}" height="${t * 0.44}" fill="${roofShade}" rx="1"/>`,
      );
      continue;
    }
    parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${building.color}" stroke="${roofShade}" stroke-width="1.5"/>`);
    if (building.roof === 'gable') {
      parts.push(
        `<line x1="${x + w / 2}" y1="${y + inner}" x2="${x + w / 2}" y2="${y + h - inner}" stroke="${roofShade}" stroke-width="1.2"/>`,
      );
    } else if (building.roof === 'hip') {
      parts.push(
        `<line x1="${x + inner}" y1="${y + h / 2}" x2="${x + w - inner}" y2="${y + h / 2}" stroke="${roofShade}" stroke-width="1.2"/>`,
        `<line x1="${x + w / 2}" y1="${y + inner}" x2="${x + w / 2}" y2="${y + h - inner}" stroke="${roofShade}" stroke-width="1.2"/>`,
      );
    }
    // 正门：朝路一侧的开口
    const [ex, ey] = building.entrance;
    parts.push(
      `<rect x="${ex * t + t * 0.28}" y="${ey * t + t * 0.28}" width="${t * 0.44}" height="${t * 0.44}" fill="${roofShade}" rx="1"/>`,
    );
  }

  for (const prop of layout.props) {
    const cx = prop.at[0] * t + t / 2;
    const cy = prop.at[1] * t + t / 2;
    // 有道具素材就贴素材：2×2 格、底边对齐，和引擎里 Sprite2D 的锚点一致
    const propLink = options.propUrl?.(prop.type);
    const propRaw = options.propArt?.get(prop.type);
    const propHref = propLink ?? (propRaw ? `data:image/png;base64,${propRaw.toString('base64')}` : undefined);
    if (propHref) {
      parts.push(
        `<image x="${(cx - t).toFixed(2)}" y="${(cy + t / 2 - t * 2).toFixed(2)}" width="${t * 2}" height="${t * 2}" href="${propHref}" preserveAspectRatio="xMidYMax meet" style="image-rendering:pixelated"/>`,
      );
      continue;
    }
    if (prop.type === 'tree') {
      parts.push(
        `<circle cx="${cx}" cy="${cy}" r="${t * 0.62}" fill="${shade(layout.palette.green, 0.55)}" opacity="0.35"/>`,
        `<circle cx="${cx}" cy="${cy}" r="${t * 0.45}" fill="${shade(layout.palette.green, 0.62)}"/>`,
      );
    } else if (prop.type === 'well') {
      parts.push(
        `<circle cx="${cx}" cy="${cy}" r="${t * 0.5}" fill="#8a8f98" stroke="#5f646d" stroke-width="1.4"/>`,
        `<circle cx="${cx}" cy="${cy}" r="${t * 0.22}" fill="#3f6f8f"/>`,
      );
    } else if (prop.type === 'lamp') {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.max(1.4, t * 0.16)}" fill="#f2c14e"/>`);
    } else if (prop.type === 'dock') {
      parts.push(
        `<rect x="${cx - t * 0.5}" y="${cy - t * 0.3}" width="${t}" height="${t * 0.6}" fill="#8b5e3c"/>`,
      );
    } else if (prop.type === 'crate') {
      parts.push(`<rect x="${cx - t * 0.3}" y="${cy - t * 0.3}" width="${t * 0.6}" height="${t * 0.6}" fill="#a9793f"/>`);
    } else if (prop.type === 'sign') {
      parts.push(`<rect x="${cx - t * 0.1}" y="${cy - t * 0.5}" width="${t * 0.2}" height="${t}" fill="#6b7280"/>`);
    } else {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.max(1, t * 0.12)}" fill="#e07aa8"/>`);
    }
  }

  // 交互点：一圈半透明色块。评审时要看得见"哪儿能碰"，不然它只存在于 layout.json
  const INTERACTION_COLORS: Record<string, string> = {
    craft: '#d98a4a',
    rest: '#8f7bd8',
    shop: '#3b9dd8',
    trade: '#2f9e5f',
    worship: '#e0c14a',
    fish: '#4aa9c9',
  };
  for (const item of layout.interactions) {
    const cx = item.at[0] * t + t / 2;
    const cy = item.at[1] * t + t / 2;
    const radius = Math.max(4, item.radius * t * 0.6);
    const color = INTERACTION_COLORS[item.kind] ?? '#8a8f98';
    parts.push(
      `<circle cx="${cx}" cy="${cy}" r="${radius.toFixed(1)}" fill="${color}" opacity="0.28"/>`,
      `<circle cx="${cx}" cy="${cy}" r="${radius.toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.2"/>`,
    );
  }

  for (const anchor of layout.anchors) {
    const cx = anchor.at[0] * t + t / 2;
    const cy = anchor.at[1] * t + t / 2;
    const color = anchor.kind === 'spawn' ? '#2f9e5f' : anchor.kind === 'exit' ? '#c94f4f' : '#3b7dd8';
    parts.push(
      `<circle cx="${cx}" cy="${cy}" r="${t * 0.55}" fill="none" stroke="${color}" stroke-width="2"/>`,
      `<circle cx="${cx}" cy="${cy}" r="${t * 0.16}" fill="${color}"/>`,
    );
  }

  if (defs.length > 0) parts.splice(1, 0, `<defs>${defs.join('')}</defs>`);
  parts.push('</svg>');
  return parts.join('\n');
}
