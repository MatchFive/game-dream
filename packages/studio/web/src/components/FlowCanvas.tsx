import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import {
  Background,
  Controls,
  MiniMap,
  NodeResizer,
  NodeToolbar,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CanvasNode, StudioAsset } from '../api/types';
import { stripStyle } from '../lib/styles';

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

type AssetNodeData = { node: CanvasNode; asset?: StudioAsset; sources?: StudioAsset[] };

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
  variants: (node: CanvasNode) => void;
  ingest: (node: CanvasNode) => void;
  retryIngest: (node: CanvasNode) => void;
  reingest: (node: CanvasNode) => void;
  ingestSelection: (ids: string[]) => void;
  openLibrary: () => void;
  rename: (node: CanvasNode, title: string) => void;
  renamingId?: string;
  renameText: string;
  setRenameText: (value: string) => void;
  startRename: (node: CanvasNode) => void;
  cancelRename: () => void;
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
              title="以这张图为基础生成 4 个变体"
              aria-label="变体 ×4"
              disabled={api?.generating}
              onClick={() => api?.variants(node)}
            >
              变体 ×4
            </button>
          )}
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
          {node.assetId && asset && asset.kind !== 'audio' && (
            <button
              type="button"
              title="切分、打标签后收进素材库，agent 就能用（可多选）"
              aria-label="入库"
              onClick={() => api?.ingest(node)}
            >
              入库
            </button>
          )}
          <button type="button" title="删除" aria-label="删除" onClick={() => api?.remove(node)}>
            删除
          </button>
        </div>
      </NodeToolbar>

      {/* 只为看提示词来决定要不要它；带画风那一行在节点上是噪声（两行 clamp 会被它占满），
          画风留在 params 里、检查器里显示 */}
      {node.prompt && <div className="rf-node-prompt">{stripStyle(node.prompt)}</div>}
      {asset ? (
        <img src={asset.url} alt="" draggable={false} />
      ) : node.status === 'error' ? (
        <div className="rf-node-failed">{node.error ?? '生成失败'}</div>
      ) : node.status === 'queued' || node.status === 'running' ? (
        // 任务一提交就占位：让人看见"这里会有一张图"，而不是对着空画布等
        <div className="rf-node-pending">生成中…</div>
      ) : (
        <div className="rf-node-missing">{node.kind}</div>
      )}
      {api?.renamingId === node.id ? (
        <input
          className="rf-node-rename"
          value={api.renameText}
          autoFocus
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => api.setRenameText(event.target.value)}
          onBlur={() => api.rename(node, api.renameText)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') api.rename(node, api.renameText);
            if (event.key === 'Escape') api.cancelRename();
          }}
        />
      ) : (
        <span
          className="rf-node-label"
          title={api?.renamingId ? undefined : '双击改名'}
          onDoubleClick={(event) => {
            event.stopPropagation();
            api?.startRename(node);
          }}
        >
          {node.title ?? asset?.name ?? node.kind}
        </span>
      )}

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

/**
 * 入库节点。
 *
 * 画布上的图本来只有人眼可见：素材库只认索引里的图集，agent 的 `list_art` 只列
 * 原始目录。这个节点就是"把这几张图变成库里能被搜到、被 agent 读到的精灵"的那一步，
 * 顺便在画布上留下"这些图被收过"的痕迹（连线指向源节点）。
 */
function IngestNode({ data, selected }: NodeProps) {
  const { node, sources = [] } = data as unknown as AssetNodeData;
  const api = useContext(CanvasApiContext);
  const running = node.status === 'running' || node.status === 'queued';
  const sprites = node.ingest?.sprites ?? 0;
  const skipped = node.ingest?.skipped ?? 0;

  return (
    <div className={`rf-node rf-ingest is-${node.status ?? 'queued'}`}>
      <NodeToolbar isVisible={selected && !running} position={Position.Top} offset={8}>
        <div className="rf-toolbar">
          {node.status !== 'error' && (
            <button type="button" onClick={() => api?.openLibrary()}>
              在素材库打开
            </button>
          )}
          {node.status === 'error' ? (
            <button
              type="button"
              title="再跑一次；已经在库里的会直接跳过"
              disabled={api?.generating || running}
              onClick={() => api?.retryIngest(node)}
            >
              重试
            </button>
          ) : (
            <button
              type="button"
              title="重新切分、打标签（标签会变，且要再花钱；非必要不用）"
              disabled={api?.generating || running}
              onClick={() => api?.reingest(node)}
            >
              重算
            </button>
          )}
          <button type="button" onClick={() => api?.remove(node)}>
            删除
          </button>
        </div>
      </NodeToolbar>

      <div className="rf-ingest-head">
        <span>入库</span>
        <span className="rf-ingest-count">{sources.length} 张</span>
      </div>
      <div className="rf-ingest-thumbs">
        {sources.slice(0, 6).map((item) => (
          <img key={item.id} src={item.url} alt="" draggable={false} />
        ))}
      </div>
      <div className="rf-ingest-state">
        {node.status === 'error' ? (
          <span className="rf-ingest-failed">{node.error ?? '入库失败'}</span>
        ) : running ? (
          <>
            <span className="rf-ingest-dot" /> 切分、打标签中…
          </>
        ) : sprites === 0 && skipped > 0 ? (
          <>已在库中 · 跳过 {skipped} 张</>
        ) : (
          <>
            <strong>{sprites}</strong> 个精灵已入库
            {skipped > 0 && ` · 另有 ${skipped} 张已在库中`}
          </>
        )}
      </div>
    </div>
  );
}

const nodeTypes = { asset: AssetNode, ingest: IngestNode };

/**
 * 画布对外暴露的视口操作。
 *
 * 视口由 React Flow 自己管，页面那边再存一份 transform 只会是过期数据
 * （旧实现就是那样：整理完画布，画面不动）。需要看哪里、放哪里，都问画布。
 */
export interface FlowCanvasHandle {
  /** 缩放到能看见全部节点 */
  fitAll: () => void;
  /** 当前视口中心在画布坐标里的位置（新节点放这儿） */
  center: () => { x: number; y: number };
  /** 这些节点如果不在视野里，就把视野挪过去 */
  focusIfOutside: (ids: string[]) => void;
}

function FlowCanvasInner({
  nodes,
  assets,
  selectedNodeId,
  selectedIds,
  generating,
  onSelect,
  onSelectionChange,
  onMove,
  onDelete,
  onDeleteMany,
  onEdit,
  onRemoveBackground,
  onResize,
  onVariants,
  onIngest,
  onRetryIngest,
  onReingest,
  onOpenLibrary,
  onRename,
  handleRef,
}: {
  nodes: CanvasNode[];
  assets: StudioAsset[];
  selectedNodeId?: string;
  /** 多选：Shift 点选 / 框选。批量入库靠它 */
  selectedIds: string[];
  generating: boolean;
  onSelect: (node?: CanvasNode) => void;
  onSelectionChange: (ids: string[]) => void;
  onMove: (id: string, x: number, y: number) => void;
  onDelete: (id: string) => void;
  /**
   * 批量删除（Delete 键 / 框选后删）。
   *
   * 不能拿 onDelete 循环调用：每次 deleteNode 都基于同一份 `nodes` 闭包做过滤，
   * 连删两个的结果是"删了第二个、第一个又回来了"。顺序改由页面一次处理。
   */
  onDeleteMany: (ids: string[]) => void;
  onEdit: (node: CanvasNode, prompt: string) => void;
  onRemoveBackground: (node: CanvasNode) => void;
  onResize: (id: string, width: number) => void;
  onVariants: (node: CanvasNode) => void;
  onIngest: (ids: string[]) => void;
  onRetryIngest: (node: CanvasNode) => void;
  onReingest: (node: CanvasNode) => void;
  onOpenLibrary: () => void;
  onRename: (id: string, title: string) => void;
  handleRef: Ref<FlowCanvasHandle>;
}) {
  const [flowNodes, setFlowNodes, onNodesChange] = useNodesState<Node>([]);
  const rf = useReactFlow();
  const wrapRef = useRef<HTMLDivElement>(null);
  /** 拖拽中不要用外部数据覆盖位置，否则节点会被拉回原位 */
  const dragging = useRef(false);

  const flowEdges = useMemo<Edge[]>(() => {
    const edges: Edge[] = [];
    const stroke = 'var(--line-strong)';
    for (const node of nodes) {
      if (node.parentId) {
        edges.push({
          id: `edge-${node.parentId}-${node.id}`,
          source: node.parentId,
          target: node.id,
          type: 'smoothstep',
          style: { strokeDasharray: '5 5', stroke, strokeWidth: 1.5 },
        });
      }
      // 入库节点是多对一：每个被收的源节点都连一条，才看得出"收了哪几张"
      for (const sourceId of node.sourceIds ?? []) {
        edges.push({
          id: `edge-${sourceId}-${node.id}`,
          source: sourceId,
          target: node.id,
          type: 'smoothstep',
          style: { strokeDasharray: '2 4', stroke, strokeWidth: 1.2 },
        });
      }
    }
    return edges;
  }, [nodes]);

  // 什么时候重建：节点增减、尺寸/prompt 变化，以及**外部改过的坐标**
  // （按代际整理画布就是只改 x/y）。必须带上位置，否则整理了画布但画面不动。
  // 拖拽过程中 draggingRef 会挡住重建，所以不会把节点拉回去。
  const shape = useMemo(
    () =>
      nodes
        .map(
          (node) =>
            `${node.id}:${node.kind}:${node.width}:${node.x},${node.y}:${node.title ?? ''}:${node.prompt ? node.prompt.length : 0}:${node.assetId ?? ''}:${node.status ?? ''}:${node.ingest?.sprites ?? ''}`,
        )
        .join('|'),
    [nodes],
  );

  // 选中集合不进 shape：选中变化不该重建节点（重建会把拖到一半的位置拉回去）。
  // 但重建发生时要用到最新的一份，所以走 ref。
  const selectedRef = useRef(selectedIds);
  selectedRef.current = selectedIds;

  useEffect(() => {
    if (dragging.current) return;
    setFlowNodes(
      nodes.map((node) => {
        const sources = (node.sourceIds ?? [])
          .map((id) => nodes.find((item) => item.id === id)?.assetId)
          .map((assetId) => assets.find((item) => item.id === assetId))
          .filter((item): item is StudioAsset => Boolean(item));
        return {
          id: node.id,
          type: node.kind === 'ingest' ? 'ingest' : 'asset',
          position: { x: node.x, y: node.y },
          data: { node, asset: assets.find((item) => item.id === node.assetId), sources },
          style: { width: node.width },
          selected: selectedRef.current.includes(node.id),
        };
      }),
    );
    // shape 已经覆盖了“哪些节点、多大、什么 prompt、什么状态”，assets 变化要重挂图片
  }, [shape, assets, setFlowNodes]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 选中里哪些真能入库：要有图、且不是音频（音频进不了 art-index） */
  const ingestable = useMemo(
    () =>
      nodes
        .filter((node) => selectedIds.includes(node.id) && node.assetId && node.kind !== 'ingest')
        .filter((node) => assets.find((item) => item.id === node.assetId)?.kind !== 'audio')
        .map((node) => node.id),
    [nodes, selectedIds, assets],
  );

  const [editingId, setEditingId] = useState<string>();  const [editText, setEditText] = useState('');
  const [renamingId, setRenamingId] = useState<string>();
  const [renameText, setRenameText] = useState('');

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
      variants: (node) => onVariants(node),
      ingest: (node) => onIngest([node.id]),
      retryIngest: (node) => onRetryIngest(node),
      reingest: (node) => onReingest(node),
      ingestSelection: (ids) => onIngest(ids),
      openLibrary: () => onOpenLibrary(),
      renamingId,
      renameText,
      setRenameText,
      startRename: (node) => {
        setRenamingId(node.id);
        setRenameText(node.title ?? '');
      },
      cancelRename: () => setRenamingId(undefined),
      rename: (node, title) => {
        const next = title.trim();
        setRenamingId(undefined);
        // 空名字等于不改，别把节点的名字清成空白
        if (next && next !== node.title) onRename(node.id, next);
      },
    }),
    [
      selectedNodeId,
      editingId,
      generating,
      editText,
      onSelect,
      onEdit,
      onRemoveBackground,
      onDelete,
      onResize,
      onVariants,
      onIngest,
      onRetryIngest,
      onReingest,
      onOpenLibrary,
      renamingId,
      renameText,
      onRename,
    ],
  );

  useImperativeHandle(
    handleRef,
    () => ({
      fitAll: () => {
        void rf.fitView({ padding: 0.12, duration: 260, maxZoom: 1.2 });
      },
      center: () => {
        const rect = wrapRef.current?.getBoundingClientRect();
        if (!rect) return { x: 240, y: 200 };
        return rf.screenToFlowPosition({
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        });
      },
      focusIfOutside: (ids) => {
        const rect = wrapRef.current?.getBoundingClientRect();
        if (!rect) return;
        const view = rf.getViewport();
        const visible = {
          x1: -view.x / view.zoom,
          y1: -view.y / view.zoom,
          x2: (rect.width - view.x) / view.zoom,
          y2: (rect.height - view.y) / view.zoom,
        };
        const targets = flowNodes.filter((node) => ids.includes(node.id));
        const outside = targets.some((node) => {
          const width = Number(node.style?.width ?? node.measured?.width ?? 200);
          const height = node.measured?.height ?? 200;
          return (
            node.position.x < visible.x1
            || node.position.y < visible.y1
            || node.position.x + width > visible.x2
            || node.position.y + height > visible.y2
          );
        });
        // 已经在视野里就别动视口——生成完画面突然跳一下比看不见更烦人
        if (outside && targets.length > 0) {
          void rf.fitView({ nodes: targets, padding: 0.35, duration: 300, maxZoom: 1 });
        }
      },
    }),
    [rf, flowNodes],
  );

  return (
    <div className="rf-wrap" ref={wrapRef}>
      <CanvasApiContext.Provider value={api}>
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          // React Flow 自己维护选中集合：Shift 点选、框选都走这里。
          // 页面只拿一份 id 列表，用来显示批量工具条和决定入库范围。
          onSelectionChange={(params) => {
            const ids = params.nodes.map((node) => node.id);
            // 只在真的变了才回调，否则父组件每次渲染都会 setState 一次
            if (ids.length !== selectedRef.current.length || ids.some((id) => !selectedRef.current.includes(id))) {
              onSelectionChange(ids);
            }
          }}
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
            setRenamingId(undefined);
          }}
          onNodesDelete={(deleted) => onDeleteMany(deleted.map((node) => node.id))}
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
        {/*
          多选工具条：单张入库在节点自己的操作条上，多选时才有意义。
          只统计能入库的（有 assetId 且不是音频）——音频进不了索引，别让人点了才报错。
        */}
        {selectedIds.length > 1 && (
          <div className="rf-bulk" role="toolbar" aria-label="批量操作">
            <span className="rf-bulk-count">已选 {selectedIds.length} 个节点</span>
            <button
              className="button primary"
              type="button"
              disabled={generating || ingestable.length === 0}
              title="切分、打标签后收进素材库（audio 不入库）"
              onClick={() => onIngest(ingestable)}
            >
              入库 {ingestable.length > 0 ? ingestable.length : ''}
            </button>
            <button className="button secondary" type="button" onClick={() => onSelectionChange([])}>
              取消选择
            </button>
          </div>
        )}
      </CanvasApiContext.Provider>
    </div>
  );
}

/**
 * 外面这层只做一件事：给 `useReactFlow` 提供 provider。
 * hooks 必须在 `<ReactFlow>` 的 provider 内部调用，否则拿不到实例。
 */
export const FlowCanvas = forwardRef<FlowCanvasHandle, Omit<React.ComponentProps<typeof FlowCanvasInner>, 'handleRef'>>(
  (props, ref) => (
    <ReactFlowProvider>
      <FlowCanvasInner {...props} handleRef={ref} />
    </ReactFlowProvider>
  ),
);
FlowCanvas.displayName = 'FlowCanvas';
