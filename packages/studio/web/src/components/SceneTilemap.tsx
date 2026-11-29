import { useEffect, useRef, useState } from 'react';
import type { EngineOverlay, EngineTilemap } from '../api/types';

/**
 * 引擎场景的格子。
 *
 * 数据来自导出时写的 `tilemap.json`——Godot 那边是把同一份格子写成
 * `TileMapLayer.tile_map_data`。所以这里画出来的地面就是引擎里跑的那块，
 * 不是照布局再画一张示意图（那种图永远比引擎里好看，等于骗自己）。
 *
 * 建筑和道具不在瓦片层里：建筑是 prefab 实例（导出时把立绘拷进 art/），
 * 道具是 Sprite（props.png 图集）。所以这两层按导出器的锚点重画一遍——
 * Billboard 底边对齐、道具 2×2 格底边对齐——看到的就是引擎里的位置。
 */
const PROP_ORDER = ['tree', 'well', 'lamp', 'crate', 'sign', 'dock', 'flower'] as const;

export function SceneTilemap({
  grid,
  overlay,
  atlasUrl,
}: {
  grid: EngineTilemap;
  overlay?: EngineOverlay | null;
  atlasUrl: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { tileSize, width, height, layers } = grid;
    canvas.width = width * tileSize;
    canvas.height = height * tileSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // 瓦片是像素图，放大时不要糊
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#1a1a16';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    let cancelled = false;
    const load = (src: string): Promise<HTMLImageElement | null> =>
      new Promise((resolve) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => resolve(null);
        image.src = src;
      });

    void (async () => {
      const artUrls = [...new Set((overlay?.buildings ?? []).map((b) => b.artUrl).filter(Boolean))] as string[];
      const [atlas, props, ...arts] = await Promise.all([
        load(atlasUrl),
        overlay?.propsUrl ? load(overlay.propsUrl) : Promise.resolve(null),
        ...artUrls.map(load),
      ]);
      if (cancelled) return;
      if (!atlas) {
        setFailed(true);
        return;
      }
      setFailed(false);
      const artByUrl = new Map<string, HTMLImageElement>();
      artUrls.forEach((url, index) => {
        const image = arts[index];
        if (image) artByUrl.set(url, image);
      });

      for (const layer of layers) {
        for (const cell of layer.cells) {
          ctx.drawImage(
            atlas,
            cell.atlas * tileSize,
            0,
            tileSize,
            tileSize,
            cell.x * tileSize,
            cell.y * tileSize,
            tileSize,
            tileSize,
          );
        }
      }

      if (!overlay) return;
      drawBuildings(ctx, overlay, tileSize, artByUrl);
      drawProps(ctx, overlay, tileSize, props);
      drawGates(ctx, overlay, tileSize);
      drawAnchors(ctx, overlay, tileSize);
    })();

    return () => {
      cancelled = true;
    };
  }, [grid, atlasUrl, overlay]);

  return (
    <div className="scene-tilemap-wrap">
      <canvas ref={canvasRef} className="scene-tilemap" />
      {failed && <span className="context-path">图集加载失败：{atlasUrl}</span>}
    </div>
  );
}

/** 建筑：有立绘按 billboard 画（等宽、底边贴格底、向上溢出），没有就退回色块。 */
function drawBuildings(
  ctx: CanvasRenderingContext2D,
  overlay: EngineOverlay,
  tileSize: number,
  artByUrl: Map<string, HTMLImageElement>,
): void {
  const px = (cells: number): number => cells * tileSize;
  // 靠下的盖住靠上的：和导出器按底边排序同一个规则
  const ordered = [...overlay.buildings].sort((a, b) => (a.y + a.h) - (b.y + b.h));
  for (const building of ordered) {
    const footprintW = px(building.w);
    const footprintH = px(building.h);
    const image = building.artUrl ? artByUrl.get(building.artUrl) : undefined;
    if (image && image.width > 0) {
      const scale = footprintW / image.width;
      const drawH = image.height * scale;
      // 底边落在 footprint 的底边，水平居中——和 prefabs.ts 的 billboard 分支一致
      ctx.drawImage(
        image,
        px(building.x),
        px(building.y) + footprintH - drawH,
        footprintW,
        drawH,
      );
      continue;
    }
    ctx.save();
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = building.color;
    ctx.fillRect(px(building.x) + 1, px(building.y) + 1, footprintW - 2, footprintH - 2);
    ctx.restore();
    ctx.strokeStyle = 'rgba(20, 18, 14, 0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(px(building.x) + 1, px(building.y) + 1, footprintW - 2, footprintH - 2);
  }
}

/** 道具：props.png 里每种道具一格（2×2 格），底边对齐格底。 */
function drawProps(
  ctx: CanvasRenderingContext2D,
  overlay: EngineOverlay,
  tileSize: number,
  props: HTMLImageElement | null,
): void {
  const cell = tileSize * 2;
  for (const prop of overlay.props) {
    const column = PROP_ORDER.indexOf(prop.type as (typeof PROP_ORDER)[number]);
    if (props && column >= 0) {
      ctx.drawImage(
        props,
        column * cell,
        0,
        cell,
        cell,
        prop.x * tileSize + tileSize / 2 - cell / 2,
        (prop.y + 1) * tileSize - cell,
        cell,
        cell,
      );
      continue;
    }
    // 没有图集就用小点：位置对得上，只是不好看
    ctx.fillStyle = prop.type === 'tree' ? 'rgba(58, 96, 44, 0.85)' : 'rgba(90, 78, 62, 0.75)';
    ctx.beginPath();
    ctx.arc(prop.x * tileSize + tileSize / 2, prop.y * tileSize + tileSize / 2, tileSize * 0.3, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 门洞：横跨甬道的一小段亮线，能看出"墙在这里开口"。 */
function drawGates(ctx: CanvasRenderingContext2D, overlay: EngineOverlay, tileSize: number): void {
  ctx.strokeStyle = 'rgba(120, 200, 240, 0.9)';
  ctx.lineWidth = Math.max(2, tileSize / 4);
  for (const gate of overlay.gates) {
    const horizontal = gate.facing === 0 || gate.facing === 2;
    const half = gate.width / 2;
    ctx.beginPath();
    if (horizontal) {
      ctx.moveTo((gate.x - half) * tileSize, gate.y * tileSize + tileSize / 2);
      ctx.lineTo((gate.x + half) * tileSize, gate.y * tileSize + tileSize / 2);
    } else {
      ctx.moveTo(gate.x * tileSize + tileSize / 2, (gate.y - half) * tileSize);
      ctx.lineTo(gate.x * tileSize + tileSize / 2, (gate.y + half) * tileSize);
    }
    ctx.stroke();
  }
}

/** 锚点：出生点实心、出口空心、其余空心小圈。 */
function drawAnchors(ctx: CanvasRenderingContext2D, overlay: EngineOverlay, tileSize: number): void {
  for (const anchor of overlay.anchors) {
    const cx = anchor.x * tileSize + tileSize / 2;
    const cy = anchor.y * tileSize + tileSize / 2;
    const radius = Math.max(3, tileSize * 0.35);
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    if (anchor.kind === 'spawn') {
      ctx.fillStyle = 'rgba(226, 96, 72, 0.95)';
      ctx.fill();
    } else {
      ctx.strokeStyle = anchor.kind === 'exit' ? 'rgba(120, 200, 240, 0.95)' : 'rgba(240, 240, 240, 0.9)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
}
