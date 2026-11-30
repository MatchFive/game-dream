import { useMemo } from 'react';
import {
  Background,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CanvasNode, StudioAsset } from '../api/types';

/**
 * 画布层改用 React Flow。
 *
 * 之前是自己实现平移/缩放/拖拽/连线，节点一多、需求一复杂（多选、框选、对齐、
 * 血缘连线跟随）就得把框架已经做好的东西再写一遍。这里只负责"把 CanvasNode
 * 映射成 React Flow 的 Node/Edge"，交互全交给库。
 *
 * 数据仍然存在 `canvas.json` 里的 CanvasNode[]：x/y/width 直接映射 position，
 * parentId 映射成一条 Edge。
 */

type AssetNodeData = { node: CanvasNode; asset?: StudioAsset };

function AssetNode({ data }: NodeProps) {
  const { node, asset } = data as unknown as AssetNodeData;
  return (
    <div className="rf-node">
      {node.prompt && <div className="rf-node-prompt">{node.prompt}</div>}
      {asset ? (
        <img src={asset.url} alt="" draggable={false} />
      ) : (
        <div className="rf-node-missing">{node.kind}</div>
      )}
      <span className="rf-node-label">{asset?.name ?? node.kind}</span>
    </div>
  );
}

const nodeTypes = { asset: AssetNode };

export function FlowCanvas({
  nodes,
  assets,
}: {
  nodes: CanvasNode[];
  assets: StudioAsset[];
}) {
  const flowNodes = useMemo<Node[]>(
    () =>
      nodes.map((node) => ({
        id: node.id,
        type: 'asset',
        position: { x: node.x, y: node.y },
        data: { node, asset: assets.find((item) => item.id === node.assetId) },
        style: { width: node.width },
      })),
    [nodes, assets],
  );

  const flowEdges = useMemo<Edge[]>(
    () =>
      nodes
        .filter((node) => node.parentId)
        .map((node) => ({
          id: `edge-${node.parentId}-${node.id}`,
          source: node.parentId as string,
          target: node.id,
          type: 'smoothstep',
          style: { strokeDasharray: '5 5', stroke: 'var(--line-strong)', strokeWidth: 1.5 },
        })),
    [nodes],
  );

  return (
    <div className="rf-wrap">
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        fitView
        minZoom={0.15}
        maxZoom={2.4}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
      >
        <Background gap={24} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
