import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useStudioState, useWorkflowsQuery } from '../api/hooks';
import { AssetAgentDialog } from '../components/AssetAgentDialog';
import { FlowCanvas, type FlowCanvasHandle } from '../components/FlowCanvas';
import { Icon } from '../components/Sprite';
import { PageHeader, PageTabs } from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';
import { deriveTitle, derivedTitle, uniqueTitle } from '../lib/naming';
import { STYLE_PRESETS, styleById, styleIdOfPrompt, stripStyle, withStyle } from '../lib/styles';
import type { CanvasNode, ComfyJob, StudioAsset } from '../api/types';

const KINDS = ['all', 'concept', 'sprite', 'screenshot', 'audio'] as const;
type Kind = (typeof KINDS)[number];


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
  const [prompt, setPrompt] = useState('');
  const [count, setCount] = useState(1);
  const [transparent, setTransparent] = useState(true);
  // 画风预设：只影响"怎么画"，内容仍由描述决定
  const [styleId, setStyleId] = useState('');
  // 尺寸留空就用工作流里写死的 1024；步数固定在图里（25），不开给用户
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  type Mode = 'image' | 'animation' | 'audio' | 'sfx';
  const [mode, setMode] = useState<Mode>('image');
  const [fps, setFps] = useState(8);
  const [loop, setLoop] = useState(true);
  /**
   * 画布选中集合。第一个当"主选中"给检查器用（浏览器里也只有一个详情面板），
   * 全部集合用来做批量入库——一张张点入库太慢，而入库本来就是按批做的。
   */
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const selectedNodeId = selectedIds[0];
  const [duration, setDuration] = useState(30);
  const [workflowId, setWorkflowId] = useState('');
  const [generating, setGenerating] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const navigate = useNavigate();
  const canvas = useRef<FlowCanvasHandle>(null);
  const saveTimer = useRef<number | undefined>(undefined);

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
  // 用选中素材当输入图做编辑（图生图/去背景）
  const [editPrompt, setEditPrompt] = useState('');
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
      if (node.kind === 'ingest') return 158;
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

  /**
   * 落盘。默认 debounce 700ms——拖拽时每个 pointermove 都写一次等于每帧一个请求。
   *
   * `immediate` 给"跑完就没下文"的状态用（入库的开始/结果/失败）：这类改动之后
   * 人往往立刻切页面，700ms 的定时器随页面一起被销毁，改动就丢了。
   */
  const persist = useCallback(
    (next: CanvasNode[], immediate = false) => {
      window.clearTimeout(saveTimer.current);
      const write = () => {
        void api
          .saveCanvas({ nodes: next, inBuild: state.data?.canvas.inBuild ?? [] })
          .catch((error: Error) => toast.push(error.message, 'error'));
      };
      if (immediate) {
        write();
        return;
      }
      saveTimer.current = window.setTimeout(write, 700);
    },
    [state.data?.canvas.inBuild, toast],
  );

  /**
   * 上次入库没跑完（关页面/刷新）的节点要救回来。
   *
   * 入库是同步请求：页面一走，前端就再也收不到结果，节点会永远停在
   * "切分、打标签中…"。服务端那边其实可能已经写完了，所以标成可重试——
   * 重试走 skipped 分支，0.02 秒就能确认结果，不花钱。
   */
  const recoveredOnce = useRef(false);
  useEffect(() => {
    // 只做一次：跑着的入库节点也会是 running，晚一步执行就会把正在跑的判成中断
    if (recoveredOnce.current || nodes.length === 0) return;
    recoveredOnce.current = true;
    const stale = nodes.filter(
      (node) => node.kind === 'ingest' && (node.status === 'running' || node.status === 'queued'),
    );
    if (stale.length === 0) return;
    const recovered = nodes.map((node) =>
      stale.includes(node)
        ? { ...node, status: 'error' as const, error: '上次入库被中断，点「重试」确认结果' }
        : node,
    );
    setNodes(recovered);
    persist(recovered, true);
  }, [nodes, persist]);

  /**
   * 老节点补名字：命名是后加的，之前建出来的节点没有 title。
   *
   * 只补一次——补完所有节点都有 title，这段就再也不会命中。
   * 用 prompt 提；没有 prompt 就用素材名（至少比 "Generated asset 4" 强）。
   */
  useEffect(() => {
    if (nodes.length === 0) return;
    const missing = nodes.filter((node) => !node.title?.trim());
    if (missing.length === 0) return;
    const taken = new Set(nodes.map((node) => node.title ?? '').filter(Boolean));
    const filled = nodes.map((node) => {
      if (node.title?.trim()) return node;
      const asset = assets.find((item) => item.id === node.assetId);
      const base = node.prompt ? deriveTitle(node.prompt) : (asset?.name ?? '');
      if (!base) return node;
      const title = uniqueTitle(base, taken);
      taken.add(title);
      return { ...node, title };
    });
    if (filled.some((node, index) => node !== nodes[index])) {
      setNodes(filled);
      persist(filled);
    }
  }, [nodes, assets, persist]);

  /**
   * 把一批生成的图放到画布上，并记下每一张的来历。
   *
   * 一次生成多张时它们共享同一个 parentId、横向排成兄弟——这样"同一次生成的变体"
   * 在画布上是一个横排，而不是散落到各处看不出关系。
   */
  /** 节点在画布上的实际占位（高度按图片比例估） */
  const nodeRect = useCallback(
    (node: CanvasNode) => ({ x: node.x, y: node.y, w: node.width, h: nodeHeight(node) }),
    [nodeHeight],
  );

  /**
   * 找一块不压住别人的位置。
   *
   * 以前是"视口中心 + (节点数 % 4) * 26"的错位，连着生成几张必然叠在一起。
   * 叠起来比放远更难受：要一张张拖开才知道下面压着什么。
   * 现在从期望位置往右、往下扫，第一个空位就用。
   */
  const findFreeSpot = useCallback(
    (
      desired: { x: number; y: number; width: number; height: number },
      occupied: Array<{ x: number; y: number; w: number; h: number }>,
      gap = 28,
    ) => {
      const hits = (x: number, y: number) =>
        occupied.some(
          (rect) =>
            x < rect.x + rect.w + gap
            && x + desired.width + gap > rect.x
            && y < rect.y + rect.h + gap
            && y + desired.height + gap > rect.y,
        );
      if (!hits(desired.x, desired.y)) return { x: desired.x, y: desired.y };
      for (let row = 0; row < 40; row += 1) {
        for (let col = 0; col < 12; col += 1) {
          if (row === 0 && col === 0) continue;
          const x = desired.x + col * (desired.width + gap);
          const y = desired.y + row * (desired.height + gap);
          if (!hits(x, y)) return { x, y };
        }
      }
      return { x: desired.x, y: desired.y };
    },
    [],
  );

  /**
   * 给一批新节点排位置：优先排在父节点下方、否则排视口中心；
   * 每个位置都要过一遍避让，同一批之间也不许互相压。
   */
  const planNodes = useCallback(
    (count: number, meta: { titleBase: string; parentId?: string; estimatedHeight?: number }) => {
      const width = 240;
      const gap = 28;
      const height = meta.estimatedHeight ?? 220;
      const parent = meta.parentId ? nodes.find((node) => node.id === meta.parentId) : undefined;
      const totalWidth = count * width + (count - 1) * gap;
      const view = canvas.current?.center() ?? { x: 240, y: 200 };
      const baseX = parent ? parent.x + (parent.width - totalWidth) / 2 : view.x - totalWidth / 2;
      const baseY = parent ? parent.y + nodeHeight(parent) + 96 : view.y - height / 2;
      const occupied = nodes.map(nodeRect);
      const taken = nodes.map((node) => node.title ?? '');
      return Array.from({ length: count }, (_, index) => {
        // 批量时按 "名 1/2/3/4" 编号，和服务端的素材名保持一致；
        // 重名（同一句话点两次）往后加序号，画布上不留两个一样的名字。
        const base = count > 1 ? `${meta.titleBase} ${index + 1}` : meta.titleBase;
        const title = uniqueTitle(base, taken);
        taken.push(title);
        const spot = findFreeSpot(
          {
            x: Math.max(80, Math.round(baseX + index * (width + gap))),
            y: Math.max(80, Math.round(baseY)),
            width,
            height,
          },
          occupied,
        );
        occupied.push({ x: spot.x, y: spot.y, w: width, h: height });
        return { ...spot, width, title };
      });
    },
    [nodes, nodeHeight, nodeRect, findFreeSpot],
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
    window.setTimeout(() => canvas.current?.fitAll(), 80);
  }

  /** 拖拽结束才调用：把新坐标写回 canvas.json（走统一的 debounce 落盘） */
  function moveNode(id: string, x: number, y: number) {
    const next = nodes.map((node) => (node.id === id ? { ...node, x, y } : node));
    setNodes(next);
    persist(next);
  }

  /** 只改宽度：节点里的图按宽度自适应，高度不需要记 */
  function resizeNode(id: string, width: number) {
    const next = nodes.map((node) => (node.id === id ? { ...node, width } : node));
    setNodes(next);
    persist(next);
  }

  /** 删一批节点：一次过滤、一次落盘（逐个删会用同一份闭包互相覆盖） */
  function deleteNodes(ids: string[]) {
    if (ids.length === 0) return;
    const gone = new Set(ids);
    const next = nodes.filter((node) => !gone.has(node.id));
    // 子节点不能留着一个指向已删除父节点的 parentId——连线会指向空气
    const cleaned = next.map((node) =>
      node.parentId && gone.has(node.parentId) ? { ...node, parentId: undefined } : node,
    );
    setNodes(cleaned);
    persist(cleaned);
    setSelectedIds((current) => current.filter((item) => !gone.has(item)));
    setSelectedId((current) => (current && cleaned.some((node) => node.assetId === current) ? current : undefined));
  }

  /** 用节点自己的 prompt 重生成，新图以它为父节点落下 */
  /** 节点现在的名字：老节点可能没 title，用 prompt 提一个，别让派生名变成"undefined_去背景" */
  function nodeTitleOf(node: CanvasNode): string {
    if (node.title?.trim()) return node.title.trim();
    if (node.prompt?.trim()) return deriveTitle(node.prompt);
    const asset = assets.find((item) => item.id === node.assetId);
    return asset?.name ?? '素材';
  }

  function editNode(node: CanvasNode, prompt: string) {
    void generate({
      prompt,
      imageAssetId: node.assetId,
      parentId: node.id,
      titleBase: nodeTitleOf(node),
      titleSuffix: t('assets.actionEdit'),
      style: node.params?.style ?? styleIdOfPrompt(node.prompt),
      ...(node.params?.width ? { width: String(node.params.width) } : {}),
      ...(node.params?.height ? { height: String(node.params.height) } : {}),
    });
  }

  /**
   * 从节点出 4 个变体。
   *
   * 走图生图（把当前这张当参考图），所以风格、配色、描边会跟着走；
   * 纯文生图那 4 张会各自跑偏，做素材根本不能用。
   */
  function variantNodes(node: CanvasNode) {
    if (!node.assetId) return;
    void generate({
      prompt: node.prompt?.trim() || t('assets.variantPrompt'),
      imageAssetId: node.assetId,
      parentId: node.id,
      count: 4,
      titleBase: nodeTitleOf(node),
      titleSuffix: t('assets.actionVariant'),
      style: node.params?.style ?? styleIdOfPrompt(node.prompt),
    });
  }

  function removeNodeBackground(node: CanvasNode) {
    if (!node.assetId) return;
    void generate({
      prompt: t('assets.removeBgPrompt'),
      imageAssetId: node.assetId,
      parentId: node.id,
      titleBase: nodeTitleOf(node),
      titleSuffix: t('assets.actionRemoveBg'),
      style: node.params?.style ?? styleIdOfPrompt(node.prompt),
    });
  }

  /**
   * 入库：把画布上的图变成素材库里"切好、打过标签"的精灵。
   *
   * 为什么值得专门做：画布上的图在此之前除了人眼谁都看不见——素材库只认索引里的
   * 图集，agent 的 list_art 只列原始目录。入库之后素材库能搜到、agent 能按标签查。
   *
   * 慢（一张 4–10 秒，要过一次视觉模型），所以先在画布上落一个 ingest 节点占位，
   * 跑完再填结果：点完按钮盯着一动不动的画布等半分钟，会让人以为没点上。
   */
  async function runIngest(nodeId: string, assetIds: string[], force = false) {
    const patch = (next: Partial<CanvasNode>) =>
      setNodes((current) => current.map((node) => (node.id === nodeId ? { ...node, ...next } : node)));
    patch({ status: 'running', error: undefined });
    try {
      const result = await api.ingest({ assetIds, force });
      const sprites = result.ingested.reduce((sum, item) => sum + item.sprites, 0);
      setNodes((current) => {
        const next = current.map((node) =>
          node.id === nodeId
            ? {
                ...node,
                status: 'done' as const,
                error: undefined,
                ingest: {
                  sprites,
                  sheets: result.sheets,
                  skipped: result.skipped ?? 0,
                  indexFile: result.indexFile,
                },
              }
            : node,
        );
        persist(next, true);
        return next;
      });
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(
        sprites > 0
          ? `已入库 ${sprites} 个精灵${result.skipped ? `（${result.skipped} 张已在库中）` : ''}`
          : `${assetIds.length} 张已在库中，跳过`,
      );
    } catch (error) {
      setNodes((current) => {
        const next = current.map((node) =>
          node.id === nodeId ? { ...node, status: 'error' as const, error: (error as Error).message } : node,
        );
        persist(next, true);
        return next;
      });
      toast.push((error as Error).message, 'error');
    }
  }

  /** 建一个 ingest 节点，排在源节点下方居中，然后开跑 */
  function ingestNodes(ids: string[]) {
    const picked = ids
      .map((id) => nodes.find((node) => node.id === id))
      .filter((node): node is CanvasNode => Boolean(node?.assetId));
    const assetIds = [...new Set(picked.map((node) => node.assetId as string))];
    if (assetIds.length === 0) {
      toast.push('选中的节点里没有可入库的图（音频不入库）', 'error');
      return;
    }
    const rects = picked.map(nodeRect);
    const left = Math.min(...rects.map((rect) => rect.x));
    const right = Math.max(...rects.map((rect) => rect.x + rect.w));
    const bottom = Math.max(...rects.map((rect) => rect.y + rect.h));
    const width = 240;
    const spot = findFreeSpot(
      { x: Math.round((left + right - width) / 2), y: Math.round(bottom + 80), width, height: 158 },
      nodes.map(nodeRect),
    );
    const node: CanvasNode = {
      id: `ingest-${Date.now().toString(36)}`,
      kind: 'ingest',
      x: spot.x,
      y: spot.y,
      width,
      sourceIds: picked.map((item) => item.id),
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    const next = [...nodes, node];
    setNodes(next);
    persist(next, true);
    window.setTimeout(() => canvas.current?.focusIfOutside([node.id]), 80);
    void runIngest(node.id, assetIds);
  }

  /**
   * 再跑一次入库节点。
   *
   * `force` 只有「重算」才给：中断过的节点不知道服务端写没写，先按跳过分支确认，
   * 已经在库里就直接出结果（0.02 秒），不用为一次刷新再花一遍模型钱。
   */
  function rerunIngest(node: CanvasNode, force: boolean) {
    const sourceIds = node.sourceIds ?? [];
    const assetIds = [
      ...new Set(
        sourceIds
          .map((id) => nodes.find((item) => item.id === id)?.assetId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (assetIds.length === 0) {
      toast.push('找不到源素材，可能已被删除', 'error');
      return;
    }
    void runIngest(node.id, assetIds, force);
  }

  /** 改名只动节点标题；素材文件名不动（改文件名会让索引和引用全失效） */
  function renameNode(id: string, title: string) {
    const next = nodes.map((node) => (node.id === id ? { ...node, title } : node));
    setNodes(next);
    persist(next);
  }

  function addToCanvas(asset: StudioAsset) {
    const width = 180;
    const height = asset.width && asset.height ? Math.round((width * asset.height) / asset.width) + 46 : 180;
    const view = canvas.current?.center() ?? { x: 200, y: 160 };
    // 手动加的也要避让：不然连点几次全叠在视口中心
    const spot = findFreeSpot(
      { x: Math.round(view.x - width / 2), y: Math.round(view.y - height / 2), width, height },
      nodes.map(nodeRect),
    );
    const node: CanvasNode = {
      id: `asset-${asset.id}-${Date.now().toString(36)}`,
      kind: 'asset',
      assetId: asset.id,
      x: spot.x,
      y: spot.y,
      width,
      title: uniqueTitle(asset.name || deriveTitle(asset.prompt ?? ''), nodes.map((node) => node.title ?? '')),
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
    /** 覆盖下方生成栏的"数量"（节点上的"变体 ×4"用） */
    count?: number;
    /** 名字的前半截：默认从 prompt 提 */
    titleBase?: string;
    /** 派生操作的短标签（去背景 / 变体 / 编辑），会拼成 `父名_标签` */
    titleSuffix?: string;
    /** 画风预设 id；派生操作不传就用原节点自己的（见 editNode / variantNodes） */
    style?: string;
  }) {
    const rawPrompt = (override?.prompt ?? prompt).trim();
    if (!rawPrompt) {
      toast.push(t('assets.promptRequired'), 'error');
      return;
    }
    /**
     * 画风只作用于"从生成栏发起"的那次。
     *
     * 派生操作（编辑/变体/去背景）带着原节点的 style 进来：一张工笔建筑没法
     * 因为生成栏此刻选着"像素"就变成像素——那是另一种素材，不是对它的编辑。
     */
    const style = styleById(override ? override.style : styleId);
    const activePrompt = withStyle(rawPrompt, style);
    // 名字在这里定一次：传给服务端当素材名，也用来做节点标题。
    // 派生节点不重新起名，而是父名 + 操作后缀。取名字要用**不带风格**的部分，
    // 否则标题会变成"青瓦民居风格中国水墨画风格矿物颜料配色"。
    const titleBase = override?.titleBase?.trim() || deriveTitle(stripStyle(rawPrompt));
    const requestName = override?.titleSuffix
      ? derivedTitle(titleBase, override.titleSuffix)
      : titleBase;
    setGenerating(true);
    try {
      if (mode === 'animation') {
        await generateAnimation();
      } else {
        const activeCount = override?.count ?? count;
        const result = await api.generate({
          prompt: activePrompt,
          count: activeCount,
          transparent: mode === 'image' ? transparent : false,
          audio: mode === 'audio',
          sfx: mode === 'sfx',
          duration: mode === 'image' ? undefined : duration,
          workflowId: mode === 'image' || mode === 'audio' ? workflowId || undefined : undefined,
          name: requestName,
          // 反向提示跟着画风走；不选画风就不传，别塞一串空串进去
          ...(mode === 'image' && style?.negative ? { negative: style.negative } : {}),
          ...(override?.imageAssetId ? { imageAssetId: override.imageAssetId } : {}),
          ...(mode === 'image' && (override?.width ?? width).trim()
            ? { width: Number(override?.width ?? width) }
            : {}),
          ...(mode === 'image' && (override?.height ?? height).trim()
            ? { height: Number(override?.height ?? height) }
            : {}),
        });
        const queued = result.jobs?.length ? result.jobs : result.job ? [result.job] : [];
        const parentId = override?.parentId ?? selectedNodeId;
        // 先把占位节点铺上画布：任务一提交就该看见"这里会有一张图"，
        // 而不是盯着空画布等几十秒，也不知道点没点上。
        // 占位高度必须估准，否则避让算的是 220、真图是 286，落地就压住邻居。
        // 有请求尺寸就按比例算，没有就按方图（素材里最常见的比例）。
        const reqWidth = Number((override?.width ?? width).trim() || 0);
        const reqHeight = Number((override?.height ?? height).trim() || 0);
        const estimatedHeight = reqWidth > 0 && reqHeight > 0
          ? Math.round(240 * (reqHeight / reqWidth)) + 46
          : 286;
        const plans = planNodes(queued.length, {
          titleBase: requestName,
          estimatedHeight,
          ...(parentId ? { parentId } : {}),
        });
        const placeholders: CanvasNode[] = queued.map((job, index) => ({
          id: `job-${job.id}`,
          kind: 'asset' as const,
          x: plans[index].x,
          y: plans[index].y,
          width: plans[index].width,
          title: plans[index].title,
          status: 'queued' as const,
          createdAt: new Date().toISOString(),
          ...(activePrompt ? { prompt: activePrompt } : {}),
          ...(parentId ? { parentId } : {}),
          ...(mode === 'image'
            ? {
                params: {
                  ...((override?.width ?? width).trim()
                    ? { width: Number(override?.width ?? width) }
                    : {}),
                  ...((override?.height ?? height).trim()
                    ? { height: Number(override?.height ?? height) }
                    : {}),
                  transparent,
                  ...(style ? { style: style.id } : {}),
                },
              }
            : {}),
        }));
        if (placeholders.length > 0) {
          setNodes((current) => [...current, ...placeholders]);
          window.setTimeout(() => {
            canvas.current?.focusIfOutside(placeholders.map((node) => node.id));
          }, 80);
        }
        // 轮询时把状态写回占位节点，让"排队 → 生成中"能被看见
        const mark = (index: number, patch: Partial<CanvasNode>) => {
          const id = placeholders[index]?.id;
          if (!id) return;
          setNodes((current) => current.map((node) => (node.id === id ? { ...node, ...patch } : node)));
        };
        const done = await Promise.all(
          queued.map((job, index) =>
            pollJob(job.id, true, (tick) =>
              mark(index, { status: tick.status === 'running' ? 'running' : 'queued' }),
            ),
          ),
        );
        await queryClient.invalidateQueries({ queryKey: ['studio'] });
        // 收尾：出图了就填进占位节点；没出图就标红，别留一个永远转圈的占位
        setNodes((current) => {
          const next = current.map((node) => {
            const index = placeholders.findIndex((item) => item.id === node.id);
            if (index < 0) return node;
            const finished = done[index];
            if (finished?.assetId) {
              return {
                ...node,
                assetId: finished.assetId,
                status: 'done' as const,
                ...(finished.workflowId ? { workflowId: finished.workflowId } : {}),
              };
            }
            return { ...node, status: 'error' as const, error: t('assets.generateFailed') };
          });
          persist(next);
          return next;
        });
        if (done.some((item) => item?.assetId)) return;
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
    const animationStyle = styleById(styleId);
    const result = await api.generate({
      prompt: withStyle(prompt, animationStyle),
      count: frames,
      animation: true,
      transparent,
      workflowId: workflowId || undefined,
      ...(animationStyle?.negative ? { negative: animationStyle.negative } : {}),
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
    setSelectedIds([animationNode.id]);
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
        setSelectedIds([atlasNode.id]);
      }
      toast.push(t('assets.atlasPacked'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function pollJob(id: string, quiet = false, onTick?: (job: ComfyJob) => void) {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const { job } = await api.job(id);
      // 每次拿到状态都回调一次：占位节点靠它显示"排队 / 生成中"
      onTick?.(job);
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
              {/* 缩放/适应交给 React Flow 自带的 Controls */}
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
          <FlowCanvas
            ref={canvas}
            nodes={nodes}
            assets={assets}
            selectedNodeId={selectedNodeId}
            selectedIds={selectedIds}
            generating={generating}
            // 选中集合由画布报上来（Shift 点选 / 框选都算）；这里只同步左栏的素材详情
            onSelectionChange={(ids) => {
              setSelectedIds(ids);
              const first = nodes.find((node) => node.id === ids[0]);
              setSelectedId(first?.assetId ?? first?.assetIds?.[0]);
            }}
            onSelect={(node) => {
              setSelectedId(node?.assetId ?? node?.assetIds?.[0]);
            }}
            onMove={moveNode}
            onDelete={(id) => deleteNodes([id])}
            onDeleteMany={deleteNodes}
            onEdit={editNode}
            onRemoveBackground={removeNodeBackground}
            onResize={resizeNode}
            onVariants={variantNodes}
            onIngest={ingestNodes}
            onRetryIngest={(node) => rerunIngest(node, false)}
            onReingest={(node) => rerunIngest(node, true)}
            onOpenLibrary={() => navigate('/library')}
            onRename={renameNode}
          />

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
            {/* 画风：只决定"怎么画"，不决定"画什么"；不选就是模型自由发挥。
                音频/音效没有画风，别摆一行点了没用的按钮。 */}
            {(mode === 'image' || mode === 'animation') && (
            <div className="style-row" role="group" aria-label={t('assets.style')}>
              <button
                type="button"
                className={`style-chip ${styleId ? '' : 'is-on'}`}
                aria-pressed={!styleId}
                onClick={() => setStyleId('')}
              >
                {t('assets.styleNone')}
              </button>
              {STYLE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`style-chip ${styleId === preset.id ? 'is-on' : ''}`}
                  aria-pressed={styleId === preset.id}
                  title={preset.tip}
                  onClick={() => setStyleId(styleId === preset.id ? '' : preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            )}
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
              {/* 节点编辑在画布节点上做（选中就浮出操作条）；这里只留只读的参数摘要 */}
              {selectedNode?.params && (
                <p className="context-note">
                  {t('assets.paramsLabel')}: {selectedNode.params.width ?? '—'}×
                  {selectedNode.params.height ?? '—'}
                  {selectedNode.params.transparent ? ` · ${t('assets.transparent')}` : ''}
                  {styleById(selectedNode.params.style)?.label
                    ? ` · ${t('assets.style')} ${styleById(selectedNode.params.style)?.label}`
                    : ''}
                </p>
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
