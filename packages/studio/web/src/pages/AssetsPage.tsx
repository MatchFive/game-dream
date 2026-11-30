import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useStudioState, useWorkflowsQuery } from '../api/hooks';
import { AssetAgentDialog } from '../components/AssetAgentDialog';
import { Icon } from '../components/Sprite';
import { PageHeader, PageTabs } from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';
import type { CanvasNode, ComfyJob, StudioAsset } from '../api/types';

const KINDS = ['all', 'concept', 'sprite', 'screenshot', 'audio'] as const;
type Kind = (typeof KINDS)[number];

interface Transform {
  x: number;
  y: number;
  scale: number;
}

export function AssetsPage() {
  const { t } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const state = useStudioState();
  const workflows = useWorkflowsQuery();

  const assets = state.data?.assets ?? [];
  const [kind, setKind] = useState<Kind>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>();
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [transform, setTransform] = useState<Transform>({ x: 40, y: 40, scale: 1 });
  const [prompt, setPrompt] = useState('');
  const [count, setCount] = useState(1);
  const [transparent, setTransparent] = useState(true);
  // 尺寸留空就用工作流里写死的 1024；步数固定在图里（25），不开给用户
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  type Mode = 'image' | 'animation' | 'audio' | 'sfx';
  const [mode, setMode] = useState<Mode>('image');
  const [fps, setFps] = useState(8);
  const [loop, setLoop] = useState(true);
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [duration, setDuration] = useState(30);
  const [workflowId, setWorkflowId] = useState('');
  const [generating, setGenerating] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ id: string; startX: number; startY: number; nodeX: number; nodeY: number } | null>(null);
  const panRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const fitted = useRef(false);

  useEffect(() => {
    if (state.data?.canvas.nodes && nodes.length === 0) setNodes(state.data.canvas.nodes);
  }, [state.data, nodes.length]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return assets.filter((asset) => {
      if (kind !== 'all' && asset.kind !== kind) return false;
      if (!term) return true;
      return asset.name.toLowerCase().includes(term) || asset.file.toLowerCase().includes(term);
    });
  }, [assets, kind, query]);

  const selected = assets.find((asset) => asset.id === selectedId);
  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId),
    [nodes, selectedNodeId],
  );
  // 在 inspector 里改 prompt 只影响"重生成"，不动节点上已有的记录
  const [nodePrompt, setNodePrompt] = useState('');
  // 用选中素材当输入图做编辑（图生图/去背景）
  const [editPrompt, setEditPrompt] = useState('');
  // 就地编辑：操作直接发生在节点上，不用跑去右边面板
  const [editingNodeId, setEditingNodeId] = useState<string>();
  const [nodeEditText, setNodeEditText] = useState('');
  useEffect(() => {
    if (selectedNode?.prompt) setNodePrompt(selectedNode.prompt);
  }, [selectedNode?.id, selectedNode?.prompt]);
  const selectedAnimation = nodes.find(
    (node) => node.id === selectedNodeId && node.kind === 'animation',
  );
  const [nameDraft, setNameDraft] = useState('');

  useEffect(() => {
    setNameDraft(selected?.name ?? '');
  }, [selected?.id, selected?.name]);

  async function renameSelected() {
    if (!selected) return;
    const next = nameDraft.trim();
    if (!next || next === selected.name) return;
    try {
      await api.renameAsset(selected.id, next);
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(t('assets.renamed'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  const nodeHeight = useCallback(
    (node: CanvasNode) => {
      if (node.kind === 'brief') return 72;
      if (node.kind === 'group') return node.width / 2 + 24;
      if (node.height) return node.height;
      // 按图片真实比例算，连线才不会接在半空中；没有尺寸时退回 4:3
      const asset = assets.find((item) => item.id === node.assetId);
      const ratio = asset?.width && asset?.height ? asset.height / asset.width : 0.75;
      // 图片高度 + 节点内边距/label/meta 的余量（连线端点靠它，差几像素不明显）
      return Math.round(node.width * ratio) + 46;
    },
    [assets],
  );

  const fitView = useCallback(
    (list: CanvasNode[]) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect || list.length === 0) {
        setTransform({ x: 40, y: 40, scale: 1 });
        return;
      }
      const minX = Math.min(...list.map((node) => node.x));
      const minY = Math.min(...list.map((node) => node.y));
      const maxX = Math.max(...list.map((node) => node.x + node.width));
      const maxY = Math.max(...list.map((node) => node.y + nodeHeight(node)));
      const width = Math.max(1, maxX - minX);
      const height = Math.max(1, maxY - minY);
      const scale = Math.min(1, Math.max(0.3, Math.min((rect.width - 72) / width, (rect.height - 72) / height)));
      setTransform({
        scale,
        x: (rect.width - width * scale) / 2 - minX * scale,
        y: (rect.height - height * scale) / 2 - minY * scale,
      });
    },
    [nodeHeight],
  );

  useEffect(() => {
    if (nodes.length > 0 && !fitted.current) {
      fitted.current = true;
      fitView(nodes);
    }
  }, [nodes, fitView]);

  const persist = useCallback(
    (next: CanvasNode[]) => {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        void api
          .saveCanvas({ nodes: next, inBuild: state.data?.canvas.inBuild ?? [] })
          .catch((error: Error) => toast.push(error.message, 'error'));
      }, 700);
    },
    [state.data?.canvas.inBuild, toast],
  );

  /**
   * 把一批生成的图放到画布上，并记下每一张的来历。
   *
   * 一次生成多张时它们共享同一个 parentId、横向排成兄弟——这样"同一次生成的变体"
   * 在画布上是一个横排，而不是散落到各处看不出关系。
   */
  const addGeneratedNodes = useCallback(
    (
      items: Array<{
        assetId: string;
        prompt?: string;
        negative?: string;
        params?: CanvasNode['params'];
        parentId?: string;
        workflowId?: string;
      }>,
    ) => {
      if (items.length === 0) return;
      const parent = items[0].parentId
        ? nodes.find((node) => node.id === items[0].parentId)
        : undefined;
      const width = 240;
      const gap = 24;
      const totalWidth = items.length * width + (items.length - 1) * gap;
      // 没有父节点就摆在视口中心（连生几张会跑出画布，这里按整排居中）
      const rect = canvasRef.current?.getBoundingClientRect();
      const centerX = rect ? (rect.width / 2 - transform.x) / transform.scale : 240;
      const centerY = rect ? (rect.height / 2 - transform.y) / transform.scale : 200;
      const stagger = (nodes.length % 4) * 26;
      const baseX = parent
        ? parent.x + (parent.width - totalWidth) / 2
        : centerX - totalWidth / 2 + stagger;
      const baseY = parent ? parent.y + nodeHeight(parent) + 96 : centerY - 120 + stagger;

      const created: CanvasNode[] = items.map((item, index) => ({
        id: `gen-${item.assetId}-${Date.now().toString(36)}-${index}`,
        kind: 'asset' as const,
        assetId: item.assetId,
        x: Math.max(80, Math.round(baseX + index * (width + gap))),
        y: Math.max(80, Math.round(baseY)),
        width,
        ...(item.prompt ? { prompt: item.prompt } : {}),
        ...(item.negative ? { negative: item.negative } : {}),
        ...(item.params ? { params: item.params } : {}),
        ...(item.parentId ? { parentId: item.parentId } : {}),
        ...(item.workflowId ? { workflowId: item.workflowId } : {}),
        status: 'done' as const,
        createdAt: new Date().toISOString(),
      }));

      setNodes((current) => {
        const next = [...current, ...created];
        persist(next);
        return next;
      });
      setSelectedNodeId(created[created.length - 1].id);
    },
    [nodes, nodeHeight, persist, transform],
  );

  /**
   * 按"代际"整理画布：没有父节点的排第一排，它们的子节点排第二排，依此类推。
   *
   * 不做严格树布局（那要算每棵子树的宽度），代际分排已经足够回答
   * "这些图是怎么一批批长出来的"——这正是画布现在缺的东西。
   */
  function layoutCanvas() {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const depthOf = (node: CanvasNode, seen = new Set<string>()): number => {
      if (!node.parentId || seen.has(node.id)) return 0;
      seen.add(node.id);
      const parent = byId.get(node.parentId);
      return parent ? depthOf(parent, seen) + 1 : 0;
    };
    const levels = new Map<number, CanvasNode[]>();
    for (const node of nodes) {
      const depth = depthOf(node);
      const row = levels.get(depth) ?? [];
      row.push(node);
      levels.set(depth, row);
    }
    const gap = 48;
    const rowGap = 110;
    let y = 160;
    const next: CanvasNode[] = [];
    for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
      const row = (levels.get(depth) ?? []).sort((a, b) => a.x - b.x);
      // 每层都从同一个 x 起排：各代左对齐，层与层之间的关系一眼能对上
      let x = 200;
      let tallest = 0;
      for (const node of row) {
        next.push({ ...node, x: Math.round(x), y: Math.round(y) });
        x += node.width + gap;
        tallest = Math.max(tallest, nodeHeight(node));
      }
      y += tallest + rowGap;
    }
    setNodes(next);
    persist(next);
    window.setTimeout(() => fitView(next), 60);
  }

  function deleteNode(id: string) {
    setNodes((current) => {
      const next = current.filter((node) => node.id !== id);
      persist(next);
      return next;
    });
    setEditingNodeId((current) => (current === id ? undefined : current));
    setSelectedNodeId((current) => (current === id ? undefined : current));
  }

  function moveNode(id: string, x: number, y: number) {
    setNodes((current) => {
      const next = current.map((node) => (node.id === id ? { ...node, x, y } : node));
      persist(next);
      return next;
    });
  }

  function addToCanvas(asset: StudioAsset) {
    const node: CanvasNode = {
      id: `asset-${asset.id}-${Date.now().toString(36)}`,
      kind: 'asset',
      assetId: asset.id,
      x: Math.round((-transform.x + 160) / transform.scale),
      y: Math.round((-transform.y + 140) / transform.scale),
      width: 180,
      // 手动拖进来的也记下它自己的 prompt（如果有），否则 inspector 里就是空的
      ...(asset.prompt ? { prompt: asset.prompt } : {}),
      ...(asset.width && asset.height ? { height: Math.round((180 * asset.height) / asset.width) } : {}),
    };
    const next = [...nodes, node];
    setNodes(next);
    persist(next);
  }

  async function toggleInBuild(asset: StudioAsset) {
    try {
      await api.useAsset(asset.id, !asset.inBuild);
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function upload(file: File) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result);
        resolve(result.slice(result.indexOf(',') + 1));
      };
      reader.onerror = () => reject(new Error('read failed'));
      reader.readAsDataURL(file);
    });
    try {
      await api.upload(file.name, data);
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(t('assets.imported', { name: file.name }));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function generate(override?: {
    prompt?: string;
    width?: string;
    height?: string;
    parentId?: string;
    /** 图生图：以这张素材为输入 */
    imageAssetId?: string;
  }) {
    const activePrompt = (override?.prompt ?? prompt).trim();
    if (!activePrompt) {
      toast.push(t('assets.promptRequired'), 'error');
      return;
    }
    setGenerating(true);
    try {
      if (mode === 'animation') {
        await generateAnimation();
      } else {
        const result = await api.generate({
          prompt: activePrompt,
          count,
          transparent: mode === 'image' ? transparent : false,
          audio: mode === 'audio',
          sfx: mode === 'sfx',
          duration: mode === 'image' ? undefined : duration,
          workflowId: mode === 'image' || mode === 'audio' ? workflowId || undefined : undefined,
          ...(override?.imageAssetId ? { imageAssetId: override.imageAssetId } : {}),
          ...(mode === 'image' && (override?.width ?? width).trim()
            ? { width: Number(override?.width ?? width) }
            : {}),
          ...(mode === 'image' && (override?.height ?? height).trim()
            ? { height: Number(override?.height ?? height) }
            : {}),
        });
        // 一次可能提交多个 job（count > 1），全部等完再一起落画布
        const queued = result.jobs?.length ? result.jobs : result.job ? [result.job] : [];
        const done = queued.length > 1
          ? await Promise.all(queued.map((item) => pollJob(item.id, true)))
          : queued.length === 1
            ? [await pollJob(queued[0].id)]
            : [];
        await queryClient.invalidateQueries({ queryKey: ['studio'] });
        const finished = done.filter((item): item is ComfyJob => Boolean(item?.assetId));
        if (finished.length > 0) {
          addGeneratedNodes(
            finished.map((item) => ({
              assetId: item.assetId as string,
              prompt: activePrompt,
              params: {
                ...((override?.width ?? width).trim()
                  ? { width: Number(override?.width ?? width) }
                  : {}),
                ...((override?.height ?? height).trim()
                  ? { height: Number(override?.height ?? height) }
                  : {}),
                ...(mode === 'image' ? { transparent } : {}),
              },
              parentId: override?.parentId ?? selectedNodeId ?? undefined,
              workflowId: item.workflowId,
            })),
          );
          return;
        }
      }
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setGenerating(false);
    }
  }

  /** 动画：一次生成 2–4 帧，落成画布上的一个 animation 节点，可再打包图集。 */
  async function generateAnimation() {
    const frames = Math.max(2, Math.min(4, count));
    const result = await api.generate({
      prompt,
      count: frames,
      animation: true,
      transparent,
      workflowId: workflowId || undefined,
    });
    const jobs = result.jobs ?? [result.job];
    const assetIds: string[] = [];
    for (const job of jobs) {
      if (!job?.id) continue;
      const done = await pollJob(job.id, true);
      if (done?.assetId) assetIds.push(done.assetId);
    }
    if (assetIds.length < 2) {
      toast.push(t('assets.animationTooFew'), 'error');
      return;
    }
    const startX = nodes.length > 0 ? Math.max(...nodes.map((node) => node.x + node.width)) + 48 : 40;
    const startY = nodes.length > 0 ? Math.min(...nodes.map((node) => node.y)) : 40;
    const frameNodes: CanvasNode[] = assetIds.map((assetId, index) => ({
      id: `frame-${Date.now().toString(36)}-${index}`,
      kind: 'asset',
      assetId,
      x: startX + index * 300,
      y: startY,
      width: 286,
    }));
    const animationNode: CanvasNode = {
      id: `animation-${Date.now().toString(36)}`,
      kind: 'animation',
      assetIds,
      x: startX + assetIds.length * 300,
      y: startY,
      width: 286,
      title: prompt.slice(0, 60),
    };
    const next = [...nodes, ...frameNodes, animationNode];
    setNodes(next);
    persist(next);
    setSelectedNodeId(animationNode.id);
    toast.push(t('assets.animationCreated', { count: assetIds.length }));
  }

  async function packAnimation(node: CanvasNode) {
    const frames = (node.assetIds ?? []).filter(Boolean);
    if (frames.length < 2) return;
    try {
      const result = await api.packAtlas({
        assetIds: frames,
        name: node.title ?? 'animation',
        fps: fps,
        loop,
      });
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      const assetId = result.atlas?.assetId;
      if (assetId) {
        const atlasNode: CanvasNode = {
          id: `atlas-${Date.now().toString(36)}`,
          kind: 'asset',
          assetId,
          x: node.x + node.width + 24,
          y: node.y,
          width: 286,
        };
        const next = [...nodes, atlasNode];
        setNodes(next);
        persist(next);
        setSelectedNodeId(atlasNode.id);
      }
      toast.push(t('assets.atlasPacked'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function pollJob(id: string, quiet = false) {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const { job } = await api.job(id);
      if (job.status === 'done') {
        if (!quiet) toast.push(t('assets.generated'));
        return job;
      }
      if (job.status === 'error') {
        toast.push(job.error ?? t('common.error'), 'error');
        return undefined;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
    toast.push(t('assets.jobRunning'), 'error');
    return undefined;
  }

  /**
   * 画布滚轮缩放。
   *
   * 不能用 React 的 onWheel：React 把 wheel 监听注册成 passive，
   * 里面调 preventDefault() 是无效的，浏览器只会刷警告
   * （`Unable to preventDefault inside passive event listener`），
   * 而且页面会跟着一起滚。必须自己挂非 passive 的监听。
   */
  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.1 : 0.9;
      // 用函数式更新：闭包里的 transform 会过期，缩放会跳
      setTransform((prev) => {
        const nextScale = Math.min(2.4, Math.max(0.3, prev.scale * factor));
        return {
          scale: nextScale,
          x: px - ((px - prev.x) / prev.scale) * nextScale,
          y: py - ((py - prev.y) / prev.scale) * nextScale,
        };
      });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <>
      <PageHeader
        title={t('studio.assets')}
        meta={`${assets.length} ${t('common.assets')}`}
        tabs={(
          <PageTabs
            items={[
              { to: '/assets', label: t('studio.assets'), end: true },
              { to: '/library', label: t('library.title') },
            ]}
          />
        )}
        actions={(
          <button className="button primary" type="button" disabled={generating} onClick={() => void generate()}>
            <Icon name="spark" /> {t('assets.generate')}
          </button>
        )}
      />

      <main className="assets-grid">
        <aside className="assets-col assets-library" aria-label={t('assets.assets')}>
          <div className="library-head">
            <div className="library-title">
              <h1>{t('assets.assets')}</h1>
              <span className="library-count">{filtered.length}</span>
            </div>
            <label className="search">
              <Icon name="search" />
              <input
                type="search"
                value={query}
                placeholder={t('assets.search')}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <div className="filters" role="group">
              {KINDS.map((item) => (
                <button
                  key={item}
                  className="filter"
                  type="button"
                  aria-pressed={kind === item}
                  onClick={() => setKind(item)}
                >
                  {item === 'all' ? t('assets.all') : t(`assets.${item === 'sprite' ? 'sprites' : item === 'concept' ? 'concepts' : item === 'screenshot' ? 'builds' : 'audio'}`)}
                </button>
              ))}
            </div>
            <label className="button secondary" style={{ textAlign: 'center' }}>
              <Icon name="folder" /> {t('assets.import')}
              <input
                type="file"
                accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.mp3,.wav,.ogg"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void upload(file);
                  event.target.value = '';
                }}
              />
            </label>
          </div>
          <div className="library-list">
            {filtered.map((asset) => (
              <button
                key={asset.id}
                className="library-item"
                type="button"
                aria-selected={asset.id === selectedId}
                onClick={() => setSelectedId(asset.id)}
              >
                <span className="thumb">
                  {asset.kind === 'audio' ? <Icon name="wave" /> : <img src={asset.url} alt="" loading="lazy" />}
                </span>
                <span className="meta">
                  <strong>{asset.name}</strong>
                  <small>
                    {asset.kind} · {Math.round(asset.bytes / 1024)} KB
                  </small>
                </span>
                {asset.inBuild && <span className="in-build">●</span>}
              </button>
            ))}
            {filtered.length === 0 && <p className="context-path">{t('assets.emptyFilter')}</p>}
          </div>
        </aside>

        <section className="assets-col assets-canvas-col" aria-label={t('assets.tagCanvas')}>
          <div className="studio-toolbar">
            <div className="studio-toolbar-actions">
              <button
                className="icon-btn"
                type="button"
                aria-label="zoom out"
                onClick={() => setTransform((current) => ({ ...current, scale: Math.max(0.3, current.scale / 1.15) }))}
              >
                <Icon name="minus" />
              </button>
              <span className="context-path">{Math.round(transform.scale * 100)}%</span>
              <button
                className="icon-btn"
                type="button"
                aria-label="zoom in"
                onClick={() => setTransform((current) => ({ ...current, scale: Math.min(2.4, current.scale * 1.15) }))}
              >
                <Icon name="plus" />
              </button>
              <button className="icon-btn" type="button" aria-label="fit" onClick={() => fitView(nodes)}>
                <Icon name="fit" />
              </button>
              <button
                className="icon-btn"
                type="button"
                aria-label={t('assets.autoLayout')}
                title={t('assets.autoLayout')}
                onClick={layoutCanvas}
              >
                <Icon name="layers" />
              </button>
            </div>
          </div>
          <div
            className="canvas-surface"
            ref={canvasRef}
            onPointerDown={(event) => {
              if (event.button !== 0 || (event.target as HTMLElement).closest('.canvas-node')) return;
              panRef.current = { x: event.clientX, y: event.clientY, tx: transform.x, ty: transform.y };
            }}
            onPointerMove={(event) => {
              if (dragRef.current) {
                const drag = dragRef.current;
                moveNode(
                  drag.id,
                  drag.nodeX + (event.clientX - drag.startX) / transform.scale,
                  drag.nodeY + (event.clientY - drag.startY) / transform.scale,
                );
                return;
              }
              if (!panRef.current) return;
              const pan = panRef.current;
              setTransform((current) => ({
                ...current,
                x: pan.tx + (event.clientX - pan.x),
                y: pan.ty + (event.clientY - pan.y),
              }));
            }}
            onPointerUp={() => {
              dragRef.current = null;
              panRef.current = null;
            }}
            onPointerLeave={() => {
              dragRef.current = null;
              panRef.current = null;
            }}
          >
            <div
              className="canvas-world"
              style={{ transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` }}
            >
              {/* 血缘连线：从父节点底部到子节点顶部。没有这层，画布上就是一堆孤立的图 */}
              <svg className="canvas-links" aria-hidden="true">
                {nodes.map((child) => {
                  if (!child.parentId) return null;
                  const parent = nodes.find((item) => item.id === child.parentId);
                  if (!parent) return null;
                  const x1 = parent.x + parent.width / 2;
                  const y1 = parent.y + nodeHeight(parent);
                  const x2 = child.x + child.width / 2;
                  const y2 = child.y;
                  const mid = (y1 + y2) / 2;
                  return (
                    <path
                      key={`link-${child.id}`}
                      d={`M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`}
                    />
                  );
                })}
              </svg>
              {nodes.map((node) => {
                const asset = assets.find((item) => item.id === node.assetId);
                return (
                <Fragment key={node.id}>
                  <div
                    className={`canvas-node canvas-node-${node.kind}`}
                    style={{ left: node.x, top: node.y, width: node.width }}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      setSelectedId(node.assetId ?? node.assetIds?.[0]);
                      setSelectedNodeId(node.id);
                      dragRef.current = {
                        id: node.id,
                        startX: event.clientX,
                        startY: event.clientY,
                        nodeX: node.x,
                        nodeY: node.y,
                      };
                    }}
                  >
                    {/* 操作就在节点上：不用先去右边找一个面板 */}
                    <div className="node-actions">
                      <button
                        type="button"
                        title={t('assets.nodeEdit')}
                        aria-label={t('assets.nodeEdit')}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          setEditingNodeId(node.id);
                          setNodeEditText(node.prompt ?? '');
                        }}
                      >
                        <Icon name="spark" />
                      </button>
                      {node.assetId && (
                        <button
                          type="button"
                          title={t('assets.removeBg')}
                          aria-label={t('assets.removeBg')}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            void generate({
                              prompt: t('assets.removeBgPrompt'),
                              imageAssetId: node.assetId,
                              parentId: node.id,
                            });
                          }}
                        >
                          <Icon name="image" />
                        </button>
                      )}
                      <button
                        type="button"
                        title={t('assets.nodeDelete')}
                        aria-label={t('assets.nodeDelete')}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          deleteNode(node.id);
                        }}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                    {(node.prompt || node.parentId) && (
                      <div className="node-meta">
                        {node.prompt && <span className="node-prompt">{node.prompt}</span>}
                        {node.parentId && <span className="node-derived">{t('assets.derivedFrom')}</span>}
                      </div>
                    )}
                    {node.kind === 'brief' && (
                      <div className="node-brief">
                        <strong>{t('common.brief')}</strong>
                        <small>{t('assets.briefHint')}</small>
                      </div>
                    )}
                    {node.kind === 'animation' && (
                      <div className="node-grid">
                        {(node.assetIds ?? [])
                          .slice(0, 4)
                          .map((id, index) => {
                            const item = assets.find((entry) => entry.id === id);
                            return (
                              <span className="node-cell" key={id}>
                                {item ? <img src={item.url} alt="" /> : null}
                                <small>{index + 1}</small>
                              </span>
                            );
                          })}
                      </div>
                    )}
                    {node.kind === 'group' && (
                      <div className="node-grid">
                        {(node.assetIds ?? []).map((id) => {
                          const item = assets.find((entry) => entry.id === id);
                          return (
                            <span className="node-cell" key={id}>
                              {item ? <img src={item.url} alt="" /> : null}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    {node.kind === 'asset' && (
                      <div className="canvas-node-thumb">
                        {asset?.kind === 'audio' ? (
                          <Icon name="wave" />
                        ) : asset ? (
                          <img src={asset.url} alt="" />
                        ) : null}
                      </div>
                    )}
                    <span className="canvas-node-label">
                      {asset?.name
                        ?? (node.kind === 'group'
                          ? `${(node.assetIds ?? []).length} ${t('common.assets')}`
                          : node.title ?? node.kind)}
                    </span>
                  </div>
                  {editingNodeId === node.id && (
                    <div
                      className="node-editor"
                      style={{
                        left: node.x,
                        top: node.y + nodeHeight(node) + 10,
                        width: Math.max(node.width, 280),
                      }}
                    >
                      <textarea
                        rows={3}
                        value={nodeEditText}
                        placeholder={t('assets.editPromptPlaceholder')}
                        onChange={(event) => setNodeEditText(event.target.value)}
                      />
                      <div className="node-editor-actions">
                        <button
                          className="button primary"
                          type="button"
                          disabled={generating || !nodeEditText.trim()}
                          onClick={() => {
                            void generate({
                              prompt: nodeEditText,
                              imageAssetId: node.assetId,
                              parentId: node.id,
                            });
                            setEditingNodeId(undefined);
                          }}
                        >
                          {generating ? t('assets.generating') : t('assets.applyEdit')}
                        </button>
                        <button
                          className="button secondary"
                          type="button"
                          onClick={() => setEditingNodeId(undefined)}
                        >
                          {t('assets.nodeCancel')}
                        </button>
                      </div>
                    </div>
                  )}
                </Fragment>
                );
              })}
            </div>
            {nodes.length === 0 && <div className="canvas-hint">{t('assets.emptyCanvas')}</div>}
          </div>

          <div className="generate-dock">
            <div className="dock-head">
              <span>{t('assets.generateArt')}</span>
              <button className="chip" type="button" onClick={() => setAgentOpen(true)}>
                <Icon name="spark" /> {t('assets.agentTitle')}
              </button>
              <span className="refs">
                {state.data?.comfyui.online ? t('common.online') : t('common.offline')}
              </span>
            </div>
            <textarea
              value={prompt}
              placeholder={t('assets.promptPlaceholder')}
              onChange={(event) => setPrompt(event.target.value)}
              rows={2}
            />
            <div className="dock-row">
              <select value={mode} onChange={(event) => setMode(event.target.value as Mode)}>
                <option value="image">{t('assets.modeImage')}</option>
                <option value="animation">{t('assets.modeAnimation')}</option>
                <option value="audio">{t('assets.modeAudio')}</option>
                <option value="sfx">{t('assets.modeSfx')}</option>
              </select>
              {mode !== 'sfx' && (
                <select value={workflowId} onChange={(event) => setWorkflowId(event.target.value)}>
                  <option value="">{t('assets.workflowAuto')}</option>
                  {(workflows.data?.workflows ?? [])
                    .filter((workflow) => (mode === 'audio' ? workflow.kind === 'audio' : workflow.kind === 'image'))
                    .map((workflow) => (
                      <option key={workflow.id} value={workflow.id}>
                        {workflow.name}
                      </option>
                    ))}
                </select>
              )}
              {mode === 'image' || mode === 'animation' ? (
                <>
                  <label className="studio-check">
                    <input type="checkbox" checked={transparent} onChange={(event) => setTransparent(event.target.checked)} />{' '}
                    <span>{t('assets.transparent')}</span>
                  </label>
                  {mode === 'image' && (
                    <>
                      <label className="studio-agent-count">
                        <span>{t('assets.width')}</span>
                        <input
                          type="number"
                          min={256}
                          max={2048}
                          step={64}
                          value={width}
                          placeholder="1024"
                          onChange={(event) => setWidth(event.target.value)}
                        />
                      </label>
                      <label className="studio-agent-count">
                        <span>{t('assets.height')}</span>
                        <input
                          type="number"
                          min={256}
                          max={2048}
                          step={64}
                          value={height}
                          placeholder="1024"
                          onChange={(event) => setHeight(event.target.value)}
                        />
                      </label>
                    </>
                  )}
                  <label className="studio-agent-count">
                    <span>{mode === 'animation' ? t('assets.frames') : t('assets.count')}</span>
                    <select
                      value={mode === 'animation' ? Math.max(2, count) : count}
                      onChange={(event) => setCount(Number(event.target.value))}
                    >
                      {(mode === 'animation' ? [2, 3, 4] : [1, 2, 3, 4]).map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              ) : (
                <label className="studio-agent-count">
                  <span>{t('assets.duration')}</span>
                  <select value={duration} onChange={(event) => setDuration(Number(event.target.value))}>
                    {(mode === 'sfx' ? [0.2, 0.4, 0.6, 1, 1.5, 2, 3] : [10, 15, 20, 30, 45, 60]).map((value) => (
                      <option key={value} value={value}>
                        {value}s
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button className="button primary" type="button" disabled={generating} onClick={() => void generate()}>
                {generating ? t('assets.generating') : t('assets.generate')}
              </button>
            </div>
            {mode === 'sfx' && <p className="dock-note">{t('assets.sfxProceduralHint')}</p>}
            {mode === 'image' && <p className="dock-note">{t('assets.sizeHint')}</p>}
          </div>
        </section>

        <aside className="assets-col assets-inspector" aria-label={t('assets.inspect')}>
          {selectedAnimation ? (
            <>
              <div className="node-grid node-grid-large">
                {(selectedAnimation.assetIds ?? []).map((id, index) => {
                  const item = assets.find((asset) => asset.id === id);
                  return (
                    <span className="node-cell" key={id}>
                      {item ? <img src={item.url} alt="" /> : null}
                      <small>{index + 1}</small>
                    </span>
                  );
                })}
              </div>
              <h2>{selectedAnimation.title ?? t('assets.modeAnimation')}</h2>
              <p className="context-path">
                {(selectedAnimation.assetIds ?? []).length} {t('assets.frames')}
              </p>
              <label className="settings-field">
                <span>FPS</span>
                <select value={fps} onChange={(event) => setFps(Number(event.target.value))}>
                  {[6, 8, 10, 12].map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <label className="studio-check">
                <input type="checkbox" checked={loop} onChange={(event) => setLoop(event.target.checked)} />{' '}
                <span>{t('assets.loop')}</span>
              </label>
              <div className="inspector-actions">
                <button className="button primary" type="button" onClick={() => void packAnimation(selectedAnimation)}>
                  <Icon name="layers" /> {t('assets.packAtlas')}
                </button>
              </div>
            </>
          ) : selected ? (
            <>
              <div className="inspector-preview">
                {selected.kind === 'audio' ? <Icon name="wave" /> : <img src={selected.url} alt={selected.name} />}
              </div>
              <div className="inspector-name">
                <input
                  value={nameDraft}
                  aria-label={t('assets.rename')}
                  onChange={(event) => setNameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void renameSelected();
                  }}
                />
                <button
                  className="button secondary"
                  type="button"
                  disabled={!nameDraft.trim() || nameDraft === selected.name}
                  onClick={() => void renameSelected()}
                >
                  {t('assets.rename')}
                </button>
              </div>
              <p className="context-path">{selected.file}</p>
              <dl className="inspector-list">
                <div>
                  <dt>{t('common.type')}</dt>
                  <dd>{selected.kind}</dd>
                </div>
                <div>
                  <dt>{t('common.size')}</dt>
                  <dd>{Math.round(selected.bytes / 1024)} KB</dd>
                </div>
                <div>
                  <dt>{t('common.source')}</dt>
                  <dd>{selected.source}</dd>
                </div>
                {selected.seed && (
                  <div>
                    <dt>{t('common.seed')}</dt>
                    <dd>{selected.seed}</dd>
                  </div>
                )}
              </dl>
              {selectedNode && (
                <div className="inspector-lineage">
                  <label className="settings-field">
                    <span>{t('assets.promptLabel')}</span>
                    <textarea
                      rows={3}
                      value={nodePrompt}
                      onChange={(event) => setNodePrompt(event.target.value)}
                    />
                  </label>
                  {selectedNode.params && (
                    <p className="context-note">
                      {t('assets.paramsLabel')}: {selectedNode.params.width ?? '—'}×
                      {selectedNode.params.height ?? '—'}
                      {selectedNode.params.transparent ? ` · ${t('assets.transparent')}` : ''}
                    </p>
                  )}
                  <div className="inspector-actions">
                    <button
                      className="button primary"
                      type="button"
                      disabled={generating || !nodePrompt.trim()}
                      onClick={() =>
                        void generate({
                          prompt: nodePrompt,
                          parentId: selectedNode.id,
                          ...(selectedNode.params?.width ? { width: String(selectedNode.params.width) } : {}),
                          ...(selectedNode.params?.height ? { height: String(selectedNode.params.height) } : {}),
                        })
                      }
                    >
                      <Icon name="spark" /> {t('assets.regenerateFrom')}
                    </button>
                  </div>
                </div>
              )}
              {selected.kind !== 'audio' && (
                <div className="inspector-lineage">
                  <label className="settings-field">
                    <span>{t('assets.editWithThis')}</span>
                    <textarea
                      rows={2}
                      value={editPrompt}
                      placeholder={t('assets.editPromptPlaceholder')}
                      onChange={(event) => setEditPrompt(event.target.value)}
                    />
                  </label>
                  <div className="inspector-actions">
                    <button
                      className="button primary"
                      type="button"
                      disabled={generating || !editPrompt.trim()}
                      onClick={() =>
                        void generate({
                          prompt: editPrompt,
                          imageAssetId: selected.id,
                          parentId: selectedNodeId,
                        })
                      }
                    >
                      <Icon name="spark" /> {t('assets.applyEdit')}
                    </button>
                    <button
                      className="button secondary"
                      type="button"
                      disabled={generating}
                      onClick={() => {
                        const preset = t('assets.removeBgPrompt');
                        setEditPrompt(preset);
                        void generate({
                          prompt: preset,
                          imageAssetId: selected.id,
                          parentId: selectedNodeId,
                        });
                      }}
                    >
                      {t('assets.removeBg')}
                    </button>
                  </div>
                </div>
              )}
              <div className="inspector-actions">
                <button className="button primary" type="button" onClick={() => addToCanvas(selected)}>
                  <Icon name="plus" /> {t('assets.addToCanvas')}
                </button>
                <button className="button secondary" type="button" onClick={() => void toggleInBuild(selected)}>
                  <Icon name="check" /> {selected.inBuild ? t('assets.inBuildRemove') : t('assets.inBuildAdd')}
                </button>
              </div>
            </>
          ) : (
            <div className="studio-agent-empty">{t('assets.selectedAsset')}</div>
          )}
        </aside>
      </main>

      <AssetAgentDialog
        open={agentOpen}
        onOpenChange={setAgentOpen}
        initialPrompt={prompt}
        onFinished={() => {
          void queryClient.invalidateQueries({ queryKey: ['studio'] });
        }}
      />
    </>
  );
}
