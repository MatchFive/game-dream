import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  MiniMap,
  NodeResizer,
  NodeToolbar,
  Position,
  ReactFlow,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CanvasNode, StudioAsset } from '../api/types';

/**
 * 画布层用 React Flow。
 *
 * 之前是自己实现平移/缩放/拖拽/连线，节点一多、需求一复杂（多选、框选、对齐、
 * 血缘连线跟随）就得把框架已经做好的东西再写一遍。这里只负责把 CanvasNode
 * 映射成 React Flow 的 Node/Edge，交互交给库。
 *
 * 数据仍然存在 `canvas.json` 里的 CanvasNode[]：x/y 映射 position，parentId 映射 Edge。
 * 拖拽结束时才把新坐标回写（每个 pointermove 都落盘等于每帧一次请求）。
 */

type AssetNodeData = { node: CanvasNode; asset?: StudioAsset };

/**
 * 节点里要用的动作，通过 context 下发。
 *
 * 不走 node.data：这些回调一旦塞进 data，每次父组件渲染都要重建整个 nodes 数组，
 * 拖拽中的位置会被覆盖回去。context 只让节点重渲染，不动位置。
 */
interface CanvasApi {
  selectedId?: string;
  editingId?: string;
  generating: boolean;
  editText: string;
  setEditText: (value: string) => void;
  startEdit: (node: CanvasNode) => void;
  cancelEdit: () => void;
  submitEdit: (node: CanvasNode) => void;
  removeBackground: (node: CanvasNode) => void;
  remove: (node: CanvasNode) => void;
  resize: (node: CanvasNode, width: number) => void;
}

const CanvasApiContext = createContext<CanvasApi | null>(null);

function AssetNode({ data, selected }: NodeProps) {
  const { node, asset } = data as unknown as AssetNodeData;
  const api = useContext(CanvasApiContext);
  const editing = api?.editingId === node.id;

  return (
    <div className="rf-node">
      {/*
        拖右/左边缘改宽度。高度不给调：图片按宽度自适应（img width:100%），
        再让用户拉高度只会把图拉变形。所以这里只提交 width。
      */}
      <NodeResizer
        isVisible={selected && !editing}
        minWidth={120}
        maxWidth={560}
        onResizeEnd={(_, params) => api?.resize(node, Math.round(params.width))}
      />
      {/* 操作条跟着选中走：画布上不需要常驻一堆按钮 */}
      <NodeToolbar isVisible={selected && !editing} position={Position.Top} offset={8}>
        <div className="rf-toolbar">
          <button
            type="button"
            title="编辑"
            aria-label="编辑"
            disabled={api?.generating}
            onClick={() => api?.startEdit(node)}
          >
            编辑
          </button>
          {node.assetId && (
            <button
              type="button"
              title="去背景"
              aria-label="去背景"
              disabled={api?.generating}
              onClick={() => api?.removeBackground(node)}
            >
              去背景
            </button>
          )}
          <button type="button" title="删除" aria-label="删除" onClick={() => api?.remove(node)}>
            删除
          </button>
        </div>
      </NodeToolbar>

      {node.prompt && <div className="rf-node-prompt">{node.prompt}</div>}
      {asset ? (
        <img src={asset.url} alt="" draggable={false} />
      ) : (
        <div className="rf-node-missing">{node.kind}</div>
      )}
      <span className="rf-node-label">{asset?.name ?? node.kind}</span>

      {editing && (
        <div
          className="rf-node-editor"
          // 节点拖动被 React Flow 接管，编辑器里要能正常选中文字
          onPointerDown={(event) => event.stopPropagation()}
        >
          <textarea
            rows={3}
            value={api?.editText ?? ''}
            placeholder="描述要改成什么，例如：换成蓝色调、加一顶帽子、去掉背景"
            onChange={(event) => api?.setEditText(event.target.value)}
            onKeyDown={(event) => {
              // Ctrl/Cmd+Enter 直接提交，省得去够按钮
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (api && api.editText.trim()) api.submitEdit(node);
              }
              if (event.key === 'Escape') api?.cancelEdit();
            }}
          />
          <div className="rf-node-editor-actions">
            <button
              className="button primary"
              type="button"
              disabled={api?.generating || !(api?.editText ?? '').trim()}
              onClick={() => api?.submitEdit(node)}
            >
              {api?.generating ? '生成中…' : '生成'}
            </button>
            <button className="button secondary" type="button" onClick={() => api?.cancelEdit()}>
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const nodeTypes = { asset: AssetNode };

export function FlowCanvas({
  nodes,
  assets,
  selectedNodeId,
  generating,
  onSelect,
  onMove,
  onDelete,
  onEdit,
  onRemoveBackground,
  onResize,
}: {
  nodes: CanvasNode[];
  assets: StudioAsset[];
  selectedNodeId?: string;
  generating: boolean;
  onSelect: (node?: CanvasNode) => void;
  onMove: (id: string, x: number, y: number) => void;
  onDelete: (id: string) => void;
  onEdit: (node: CanvasNode, prompt: string) => void;
  onRemoveBackground: (node: CanvasNode) => void;
  onResize: (id: string, width: number) => void;
}) {
  const [flowNodes, setFlowNodes, onNodesChange] = useNodesState<Node>([]);
  /** 拖拽中不要用外部数据覆盖位置，否则节点会被拉回原位 */
  const dragging = useRef(false);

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

  // 什么时候重建：节点增减、尺寸/prompt 变化，以及**外部改过的坐标**
  // （按代际整理画布就是只改 x/y）。必须带上位置，否则整理了画布但画面不动。
  // 拖拽过程中 draggingRef 会挡住重建，所以不会把节点拉回去。
  const shape = useMemo(
    () =>
      nodes
        .map(
          (node) =>
            `${node.id}:${node.width}:${node.x},${node.y}:${node.prompt ? node.prompt.length : 0}:${node.assetId ?? ''}`,
        )
        .join('|'),
    [nodes],
  );

  useEffect(() => {
    if (dragging.current) return;
    setFlowNodes(
      nodes.map((node) => ({
        id: node.id,
        type: 'asset',
        position: { x: node.x, y: node.y },
        data: { node, asset: assets.find((item) => item.id === node.assetId) },
        style: { width: node.width },
        selected: node.id === selectedNodeId,
      })),
    );
    // shape 已经覆盖了“哪些节点、多大、什么 prompt”，assets 变化要重挂图片
  }, [shape, assets, setFlowNodes]); // eslint-disable-line react-hooks/exhaustive-deps

  const [editingId, setEditingId] = useState<string>();
  const [editText, setEditText] = useState('');

  const api = useMemo<CanvasApi>(
    () => ({
      selectedId: selectedNodeId,
      editingId,
      generating,
      editText,
      setEditText,
      startEdit: (node) => {
        setEditingId(node.id);
        setEditText(node.prompt ?? '');
        onSelect(node);
      },
      cancelEdit: () => setEditingId(undefined),
      submitEdit: (node) => {
        const text = editText.trim();
        if (!text) return;
        setEditingId(undefined);
        onEdit(node, text);
      },
      removeBackground: (node) => onRemoveBackground(node),
      remove: (node) => {
        setEditingId((current) => (current === node.id ? undefined : current));
        onDelete(node.id);
      },
      resize: (node, width) => onResize(node.id, width),
    }),
    [selectedNodeId, editingId, generating, editText, onSelect, onEdit, onRemoveBackground, onDelete, onResize],
  );

  return (
    <div className="rf-wrap">
      <CanvasApiContext.Provider value={api}>
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onNodeDragStart={() => {
            dragging.current = true;
          }}
          onNodeDragStop={(_, node) => {
            dragging.current = false;
            const x = Math.round(node.position.x);
            const y = Math.round(node.position.y);
            const source = nodes.find((item) => item.id === node.id);
            // 位置没变就别写盘，拖动时手一抖也会触发 dragStop
            if (source && (source.x !== x || source.y !== y)) onMove(node.id, x, y);
          }}
          onNodeClick={(_, node) => {
            onSelect(nodes.find((item) => item.id === node.id));
          }}
          onPaneClick={() => {
            onSelect(undefined);
            setEditingId(undefined);
          }}
          onNodesDelete={(deleted) => {
            for (const node of deleted) onDelete(node.id);
          }}
          fitView
          minZoom={0.15}
          maxZoom={2.4}
          nodesConnectable={false}
          selectionOnDrag
          multiSelectionKeyCode="Shift"
          deleteKeyCode={['Backspace', 'Delete']}
          // 吸附到 16 格：手拖很难摆整齐，按代际整理是自动的，零散摆放靠它
          snapToGrid
          snapGrid={[16, 16]}
        >
          <Background gap={24} size={1} />
          <Controls showInteractive={false} />
          {/*
            节点多了才显示小地图。少于十几个节点时 fitView 已经能看全，
            小地图的视口遮罩会盖满整个缩略图——看上去就是一块灰，没有信息量。
          */}
          {nodes.length > 12 && (
            <MiniMap
              pannable
              zoomable
              style={{ width: 168, height: 112 }}
              maskColor="rgba(28,26,22,0.14)"
              nodeStrokeColor="var(--line-strong)"
              nodeColor={(node) => ((node.data as AssetNodeData)?.asset ? '#7d8268' : '#c9c4b4')}
            />
          )}
        </ReactFlow>
      </CanvasApiContext.Provider>
    </div>
  );
}
