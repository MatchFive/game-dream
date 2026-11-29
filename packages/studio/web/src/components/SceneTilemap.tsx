import { useEffect, useRef, useState } from 'react';
import type { EngineTilemap } from '../api/types';

/**
 * 引擎场景的格子。
 *
 * 数据来自导出时写的 `tilemap.json`——Godot 那边是把同一份格子写成
 * `TileMapLayer.tile_map_data`。所以这里画出来的地面就是引擎里跑的那块，
 * 不是照布局再画一张示意图（那种图永远比引擎里好看，等于骗自己）。
 */
export function SceneTilemap({ grid, atlasUrl }: { grid: EngineTilemap; atlasUrl: string }) {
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
    };
    image.onerror = () => {
      if (!cancelled) setFailed(true);
    };
    image.src = atlasUrl;
    return () => {
      cancelled = true;
    };
  }, [grid, atlasUrl]);

  return (
    <div className="scene-tilemap-wrap">
      <canvas ref={canvasRef} className="scene-tilemap" />
      {failed && <span className="context-path">图集加载失败：{atlasUrl}</span>}
    </div>
  );
}
