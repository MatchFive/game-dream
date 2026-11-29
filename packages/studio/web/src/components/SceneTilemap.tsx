import { useEffect, useRef, useState } from 'react';
import type { EngineOverlay, EngineTilemap } from '../api/types';

/**
 * 引擎场景的格子。
 *
 * 数据来自导出时写的 `tilemap.json`——Godot 那边是把同一份格子写成
 * `TileMapLayer.tile_map_data`。所以这里画出来的地面就是引擎里跑的那块，
 * 不是照布局再画一张示意图（那种图永远比引擎里好看，等于骗自己）。
 *
 * 建筑和道具不在瓦片层里（它们是 prefab 实例和 Sprite），所以要叠一层
 * `layout.json`：否则一眼看去场地是空的，等于告诉人"没摆东西"。
 */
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
    const image = new Image();
    image.onload = () => {
      if (cancelled) return;
      setFailed(false);
      for (const layer of layers) {
        for (const cell of layer.cells) {
          ctx.drawImage(
            image,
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
      if (overlay) drawOverlay(ctx, overlay, tileSize);
    };
    image.onerror = () => {
      if (!cancelled) setFailed(true);
    };
    image.src = atlasUrl;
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

/**
 * 叠加建筑 / 道具 / 锚点。
 *
 * 只用矩形和点，不画贴图：这一层的用途是"东西摆在哪儿"，不是最终外观——
 * 真外观在 Godot 里看（这里画得再漂亮也不能证明引擎里对）。
 */
function drawOverlay(ctx: CanvasRenderingContext2D, overlay: EngineOverlay, tileSize: number): void {
  const px = (cells: number): number => cells * tileSize;

  // 建筑：填色取自 kit 的 prefab 颜色，半透明；楼层多的描粗一点，能看出高低
  for (const building of overlay.buildings) {
    ctx.save();
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = building.color;
    ctx.fillRect(px(building.x) + 1, px(building.y) + 1, px(building.w) - 2, px(building.h) - 2);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(20, 18, 14, 0.55)';
    ctx.lineWidth = Math.min(2, Math.max(1, tileSize / 12)) + Math.min(1, building.floors - 1);
    ctx.strokeRect(px(building.x) + 1, px(building.y) + 1, px(building.w) - 2, px(building.h) - 2);
    ctx.restore();
  }

  // 道具：小点，按种类稍微区分大小（树比花显眼）
  for (const prop of overlay.props) {
    const size = prop.type === 'tree' ? tileSize * 0.7 : prop.type === 'flower' ? tileSize * 0.3 : tileSize * 0.5;
    ctx.fillStyle = prop.type === 'tree'
      ? 'rgba(58, 96, 44, 0.85)'
      : prop.type === 'lamp'
        ? 'rgba(240, 190, 90, 0.9)'
        : 'rgba(90, 78, 62, 0.75)';
    ctx.beginPath();
    ctx.arc(px(prop.x) + tileSize / 2, px(prop.y) + tileSize / 2, size / 2, 0, Math.PI * 2);
    ctx.fill();
  }

  // 门洞：横跨甬道的一小段亮线，能看出"墙在这里开口"
  ctx.strokeStyle = 'rgba(120, 200, 240, 0.9)';
  ctx.lineWidth = Math.max(2, tileSize / 4);
  for (const gate of overlay.gates) {
    const horizontal = gate.facing === 0 || gate.facing === 2;
    const half = gate.width / 2;
    ctx.beginPath();
    if (horizontal) {
      ctx.moveTo(px(gate.x - half), px(gate.y) + tileSize / 2);
      ctx.lineTo(px(gate.x + half), px(gate.y) + tileSize / 2);
    } else {
      ctx.moveTo(px(gate.x) + tileSize / 2, px(gate.y - half));
      ctx.lineTo(px(gate.x) + tileSize / 2, px(gate.y + half));
    }
    ctx.stroke();
  }

  // 锚点：出生点实心、出口空心、其余是小方块
  for (const anchor of overlay.anchors) {
    const cx = px(anchor.x) + tileSize / 2;
    const cy = px(anchor.y) + tileSize / 2;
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
