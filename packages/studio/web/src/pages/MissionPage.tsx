import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAgentFeed, useProjectSnapshot } from '../api/hooks';
import { MissionChat, type RequestEditForm } from '../components/MissionChat';
import { MissionStage, type StageTab } from '../components/MissionStage';
import { useToast } from '../components/Toast';
import { formatDate, useI18n } from '../i18n';
import type { RequestSummary } from '../api/types';

/**
 * 任务页：左边对话，右边看产物。
 *
 * 结构见 `docs/design/mission-v2.md`。这一版把页面收成两栏：
 * - 左栏只说一件事——这轮对话发生了什么（需求列表收进 ☰ 抽屉，输入框贴在底部）；
 * - 右栏只说一件事——产物长什么样（预览 / 场景 / 验证三个页签）。
 *
 * 之前是三栏 + 五种职责 + 三处重复（列表、计划、执行各说一遍），
 * 想找"它做到哪了"得先辨认它属于哪张卡。
 */
export function MissionPage() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const snapshot = useProjectSnapshot();
  const agent = useAgentFeed();

  const [tab, setTab] = useState<StageTab>('preview');
  const [sceneId, setSceneId] = useState<string>();
  const [selectedBuilding, setSelectedBuilding] = useState<string>();
  const [playUrl, setPlayUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState<string>();

  const build = snapshot.data?.build;
  const latest = build?.latestRun;
  const screenshot = build?.screenshot?.url;

  const requestsQuery = useQuery({ queryKey: ['studio', 'requests'], queryFn: api.requests });
  const settingsQuery = useQuery({
    queryKey: ['studio', 'settings'],
    queryFn: api.settings,
    staleTime: 60_000,
  });
  const sidebarWidth = Math.min(720, Math.max(320, settingsQuery.data?.settings.layout?.sidebarWidth ?? 420));

  /**
   * 这一轮到底在干什么。
   *
   * 以前只有 `status === 'running'` 才算"在跑"，于是 `awaiting-approval`（在等人批准）
   * 被当成"已结束"：发送键亮着、没有任何提示，实际上进程正卡在那儿等人点头。
   * 现在三种活着的状态都算 live，并把"最后一次活动时间"和"待批请求"一起给到界面。
   */
  const activeBatch = agent.data?.active;
  const activeRun = activeBatch?.candidates?.[0];
  const liveStatus = activeBatch?.status === 'running'
    || activeBatch?.status === 'queued'
    || activeBatch?.status === 'awaiting-approval'
    ? activeBatch.status
    : undefined;
  const pendingApproval = activeRun?.approvals.find((approval) => approval.status === 'pending');
  const lastEvent = activeRun?.events?.[activeRun.events.length - 1];
  const live = liveStatus
    ? {
        status: liveStatus,
        ...(activeBatch?.createdAt ? { startedAt: activeBatch.createdAt } : {}),
        ...(lastEvent?.at ? { lastEventAt: lastEvent.at } : {}),
        ...(typeof lastEvent?.tool === 'string' ? { lastTool: lastEvent.tool } : {}),
        ...(pendingApproval
          ? {
              approval: {
                id: pendingApproval.id,
                tool: pendingApproval.tool,
                args: pendingApproval.args,
                createdAt: pendingApproval.createdAt,
              },
            }
          : {}),
      }
    : undefined;
  const running = Boolean(live);

  const activityQuery = useQuery({
    queryKey: ['studio', 'activity'],
    queryFn: api.activity,
    refetchInterval: 5000,
  });
  const activity = activityQuery.data;

  // 产物：游戏自己的一帧截图。没有场景的工程（用 request run 做的）靠它显示"东西是什么样"
  const shotMeta = useQuery({
    queryKey: ['studio', 'shot'],
    queryFn: api.gameShotMeta,
    refetchInterval: 15_000,
  });
  const shotAvailable = Boolean(shotMeta.data?.available);

  const requests = requestsQuery.data?.requests ?? [];
  const activeRequest: RequestSummary | undefined =
    requests.find((item) => item.id === requestId) ?? requests[0];

  /**
   * 看哪一轮：空 = 最新一轮（跑起来会自动跟到新的那一轮）。
   *
   * 每轮一个会话文件（`.gamedream/studio/sessions/<runId>.json`），
   * 之前是所有轮共写一份、下一次执行直接覆盖——历史根本存不住。
   */
  const [roundId, setRoundId] = useState<string>();
  const sessionQuery = useQuery({
    queryKey: ['studio', 'session', activeRequest?.id ?? '', roundId ?? ''],
    queryFn: () =>
      api.session({
        ...(activeRequest?.id ? { request: activeRequest.id } : {}),
        ...(roundId ? { round: roundId } : {}),
      }),
    // 跑的时候要跟上，不跑时慢一点就够——单轮记录也可能几百 KB
    refetchInterval: running ? 1500 : 6000,
  });
  const rounds = sessionQuery.data?.rounds ?? [];

  const scenesQuery = useQuery({ queryKey: ['studio', 'scenes'], queryFn: api.scenes });
  const allScenes = scenesQuery.data?.scenes ?? [];
  /**
   * 场景页签看什么：优先看这条需求产出的场景。
   *
   * 但需求多半是 CLI 建的、和场景没连过关系——这时按需求过滤就是一片空白
   * （项目里明明有 5 个场景）。所以"联到 0 个"时退回全部，并在页签上说明这是全部。
   */
  const linkedScenes = useMemo(
    () =>
      activeRequest
        ? allScenes.filter((item) => activeRequest.scenes.some((ref) => ref.sceneId === item.id))
        : allScenes,
    [activeRequest, allScenes],
  );
  const scenes = linkedScenes.length > 0 ? linkedScenes : allScenes;
  const activeSceneId = sceneId ?? scenes[0]?.id;
  const sceneQuery = useQuery({
    queryKey: ['studio', 'scene', activeSceneId],
    queryFn: () => api.scene(activeSceneId as string),
    enabled: Boolean(activeSceneId),
  });
  const scene = sceneQuery.data?.scene;

  const stageName = scene?.name ?? snapshot.data?.project.name ?? 'Project';
  const stageMeta = scene
    ? `${build?.engine ?? '—'} · ${scene.layout.buildings.length} ${t('common.buildings')} · ${formatDate(scene.createdAt, locale)}`
    : `${build?.engine ?? '—'} · ${snapshot.data?.assets.length ?? 0} ${t('common.assets')}`;

  async function refreshAll(): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: ['studio'] });
  }

  /**
   * 发一句话。
   *
   * 有需求就是"接着说"，没有就先建一个——这是对话区该有的手感，
   * 不是每次改个措辞都新开一条需求。每轮执行都往同一份 session 里追加，
   * 所以左栏看得到前几轮说过什么。
   */
  async function send(text: string) {
    const prompt = text.trim();
    if (!prompt) return;
    setBusy(true);
    try {
      let id = activeRequest?.id;
      if (!id) {
        const created = await api.createRequest({ prompt });
        id = created.request.id;
        setRequestId(id);
      }
      await api.startAgent({ prompt, requestId: id });
      // 新的一轮开始了，视图跟到最新，而不是停在看的那一轮
      setRoundId(undefined);
      // 立刻把会话拉一次，否则要等到下一次轮询才看见自己那句话
      await queryClient.invalidateQueries({ queryKey: ['studio', 'session'] });
      await refreshAll();
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  /** 待批请求：允许/拒绝都要立刻刷新，否则界面还停在"需要你确认" */
  async function decideApproval(allowed: boolean) {
    const batchId = activeBatch?.id;
    const runId = activeRun?.id;
    if (!batchId || !runId || !pendingApproval) return;
    try {
      await api.approve(batchId, runId, pendingApproval.id, allowed);
      await refreshAll();
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function stop() {
    const batchId = agent.data?.active?.id;
    if (!batchId) return;
    try {
      await api.cancelBatch(batchId);
      await refreshAll();
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function createRequest(prompt: string) {
    const text = prompt.trim();
    if (!text) return;
    try {
      const created = await api.createRequest({ prompt: text });
      setRequestId(created.request.id);
      await queryClient.invalidateQueries({ queryKey: ['studio', 'requests'] });
      toast.push(t('studio.requestCreated'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
      throw error;
    }
  }

  async function saveRequest(form: RequestEditForm) {
    if (!activeRequest) return;
    try {
      await api.updateRequest(activeRequest.id, {
        title: form.title,
        prompt: form.prompt,
        acceptance: form.acceptance.split('\n'),
        constraints: form.constraints.split('\n'),
      });
      await queryClient.invalidateQueries({ queryKey: ['studio', 'requests'] });
      toast.push(t('studio.requestSaved'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function markRequest(status: RequestSummary['status']) {
    if (!activeRequest) return;
    try {
      await api.setRequestStatus(activeRequest.id, status);
      await queryClient.invalidateQueries({ queryKey: ['studio', 'requests'] });
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function captureShot() {
    setBusy(true);
    try {
      const result = await api.captureGameShot();
      if (result.ok) {
        await shotMeta.refetch();
        toast.push(t('studio.shotDone'));
      } else {
        toast.push(result.error ?? t('studio.shotFailed'), 'error');
      }
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function runVerify(visual = false) {
    setBusy(true);
    try {
      await api.verify(visual);
      await refreshAll();
      toast.push(t('studio.verificationPassed'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function startPlaytest() {
    try {
      const result = await api.startPlaytest();
      if (result?.url) {
        setPlayUrl(result.url);
        setTab('preview');
      } else {
        toast.push(t('studio.playExternal'));
      }
    } catch (error) {
      toast.push((error as Error).message, 'error');
    }
  }

  async function buildFromRequest() {
    if (!activeRequest) return;
    setBusy(true);
    try {
      const result = await api.buildScene({
        prompt: activeRequest.prompt,
        requestId: activeRequest.id,
      });
      await refreshAll();
      setTab('scene');
      if (result?.scene?.id) setSceneId(result.scene.id);
      toast.push(t('studio.requestSceneBuilt'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  /**
   * 人改布局：拖一栋房、转一个门。
   *
   * 服务端重渲染 SVG 并返回新场景；失败（出界/压房子/压水）就把原因直接给出来——
   * 拖着不动比弹一句"保存失败"有用得多。
   */
  async function editBuilding(
    edit:
      | { op: 'move'; buildingId: string; x: number; y: number }
      | { op: 'face'; buildingId: string; facing: number },
  ) {
    if (!scene) return;
    setBusy(true);
    try {
      await api.editScene(scene.id, edit);
      await sceneQuery.refetch();
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function exportCurrentScene() {
    if (!scene) return;
    setBusy(true);
    try {
      const result = await api.exportScene(scene.id);
      await refreshAll();
      toast.push(t('studio.exported', { files: result.files }));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main
      className="mission-grid"
      style={{ gridTemplateColumns: `${sidebarWidth}px minmax(0, 1fr)` }}
    >
      <MissionChat
        request={activeRequest}
        requests={requests}
        plan={activity?.plan}
        agent={agent.data}
        connected={agent.connected}
        session={sessionQuery.data}
        rounds={rounds}
        roundId={roundId}
        onRound={setRoundId}
        model={settingsQuery.data?.settings.model.model ?? ''}
        busy={busy}
        running={running}
        live={live}
        onApprove={(allowed) => void decideApproval(allowed)}
        onSend={(text) => void send(text)}
        onStop={() => void stop()}
        onSelectRequest={(id) => {
          setRequestId(id);
          setRoundId(undefined);
          setSceneId(undefined);
          setSelectedBuilding(undefined);
        }}
        onCreateRequest={createRequest}
        onSaveRequest={saveRequest}
        onMark={(status) => void markRequest(status)}
        onChanged={() => void refreshAll()}
      />
      <MissionStage
        tab={tab}
        onTab={setTab}
        stageName={stageName}
        stageMeta={stageMeta}
        latest={latest}
        shotAvailable={shotAvailable}
        shotAt={shotMeta.data?.at}
        screenshot={screenshot}
        playUrl={playUrl}
        scene={scene}
        scenes={scenes}
        activeSceneId={activeSceneId}
        onScene={setSceneId}
        selectedBuilding={selectedBuilding}
        onSelectBuilding={setSelectedBuilding}
        onEditBuilding={(edit) => void editBuilding(edit)}
        markers={activity?.markers ?? []}
        request={activeRequest}
        busy={busy}
        onPlay={() => void startPlaytest()}
        onCapture={() => void captureShot()}
        onVisualReview={() => void runVerify(true)}
        onExport={() => void exportCurrentScene()}
        onBuildScene={() => void buildFromRequest()}
        onVerify={() => void runVerify(false)}
      />
    </main>
  );
}
