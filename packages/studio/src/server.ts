import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentManager, AGENT_POLICY_TOOLS } from './agent.js';
import { AssetAgentManager } from './asset-agent.js';
import { isLoopbackAddress, pickPath, type DialogRequest } from './dialog.js';
import { createAnimationAtlas } from './animation-atlas.js';
import { readActivity, readSessionTranscript } from './activity.js';
import { collectAgentMetrics, diagnoseAgentMetrics } from './agent-metrics.js';
import { listRounds, readRound } from './sessions.js';
import { assertLibraryUsable, ingestAssets } from './ingest.js';
import { createOpenAIDescriber } from '@gamedream/scene';
import {
  createRequest,
  findRequestForScene,
  linkBatch,
  linkExport,
  linkScene,
  listRequests,
  loadRequest,
  updateRequest,
  requestStats,
  saveRequest,
  setRequestStatus,
  REQUEST_STATUSES,
  type RequestStatus,
} from './requests.js';
import {
  initializeProjectLocation,
  listProjects,
  projectNameForDirectory,
  readRecentProjects,
  rememberProject,
  type ProjectEngine,
} from './projects.js';
import {
  loadStudioSettings,
  publicStudioSettings,
  saveStudioSettings,
  settingsPath,
  studioEnv,
  type StudioSettings,
} from './settings.js';
import { findAsset, loadCanvas, loadProject, mimeForFile, renameAsset, saveCanvas, scanAssets, setInBuild, syncBuildAssets, toggleInBuild } from './assets.js';
import { ComfyAudioRunner, ComfyWorkflowRunner } from './comfyui.js';
import { WorkflowRegistry } from './workflows.js';
import { generateSfx } from './sfx.js';
import { runScreenshot } from '@gamedream/godot';
import { detectEngine, writeEngineMarker } from './project.js';
import {
  artDir,
  autoKitId,
  buildScene,
  ensureArtwork,
  exportScene,
  listEngineScenes,
  listScenes,
  artworkStale,
  loadScene,
  sceneAttachPrompt,
  sceneIntegration,
  readEngineOverlay,
  readEngineTilemap,
  editScene,
  reviewScene,
  sceneKits,
  resolveKit,
  rerenderScene,
} from './scenes.js';
import { exportBadcase, sceneInsights } from './insights.js';
import { generateArtwork, planKitArtwork, type ArtworkGenerateState } from './scene-art.js';
import {
  deleteLibraryAsset,
  deleteLibrarySprite,
  librarySprites,
  libraryState,
  libraryThumbnail,
  setSpritePrefab,
} from './library.js';
import {
  assertTrustedMutation,
  HttpSecurityError,
  isImageRelativePath,
  isSafeGodotBin,
  isSensitiveRelativePath,
} from './security.js';
import {
  appendRun,
  loadProjectSnapshot,
  runId,
  uploadFile,
  type VerifyRun,
} from './project.js';
import type { CanvasNode, ComfyUiConfig, StudioState } from './types.js';

export interface StudioServerOptions {
  projectDir: string;
  host?: string;
  port?: number;
  comfyui?: Partial<ComfyUiConfig>;
  cliEntry?: string;
  /**
   * 写工作区锁（`<workspace>/.gamedream/studio/server.json`），默认不写。
   * 只有 `dream studio` 这个入口需要它；项目子实例（同进程、port 0）和测试都不该写，
   * 否则会把主实例的锁盖成自己的端口。
   */
  lock?: boolean;
  workspaceDir?: string;
  openDialog?: (request: DialogRequest) => Promise<string | undefined>;
}

interface StudioRuntime {
  root: string;
  getSettings(): StudioSettings;
  getEnv(): NodeJS.ProcessEnv;
  getComfyui(): ComfyUiConfig;
  getRunner(): ComfyWorkflowRunner;
  getAudioRunner(): ComfyAudioRunner;
  getAssetAgent(): AssetAgentManager;
  /** 场景素材生成任务：页面按 id 轮询"补到第几张了" */
  artTasks: Map<string, ArtworkGenerateState>;
  generateSceneArtwork(prompt: string, transparent?: boolean): Promise<string | null>;
}

export interface StudioServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

async function readJson(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('request body is too large');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('invalid JSON body');
  }
}

function contentTypeFor(file: string): string {
  const extension = extname(file).toLowerCase();
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
  };
  return types[extension] ?? mimeForFile(file);
}

function serveFile(
  request: IncomingMessage,
  response: ServerResponse,
  file: string,
  cache: boolean,
): void {
  if (!existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404);
    response.end('Not found');
    return;
  }
  response.writeHead(200, {
    'content-type': contentTypeFor(file),
    'content-length': statSync(file).size,
    'cache-control': cache ? 'public, max-age=60' : 'no-store',
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  createReadStream(file).pipe(response);
}

function rewritePlaytestUrl(value: string, base = '/play/'): string {
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/play/')) {
    return value;
  }
  if (value === '/play') return value;
  return `${base}${value.slice(1)}`;
}

function rewritePlaytestCss(css: string, base = '/play/'): string {
  return css
    .replace(
      /url\(\s*(['"]?)(\/[^)'"]*)\1\s*\)/gi,
      (_match, quote: string, value: string) =>
        `url(${quote}${rewritePlaytestUrl(value, base)}${quote})`,
    )
    .replace(
      /@import\s+(['"])(\/[^'"]*)\1/gi,
      (_match, quote: string, value: string) =>
        `@import ${quote}${rewritePlaytestUrl(value, base)}${quote}`,
    );
}

function playtestRuntimeShim(base: string): string {
  return `<script>(function(){
var base=${JSON.stringify(base)};
function rewrite(value){
  if(typeof value!=="string"||!value.startsWith("/")||value.startsWith("//")||value.startsWith("/play/")||value==="/play")return value;
  return base+value.slice(1);
}
var nativeFetch=window.fetch;
if(nativeFetch){
  window.fetch=function(input,init){
    if(typeof input==="string")input=rewrite(input);
    else if(input instanceof Request){var url=rewrite(input.url);if(url!==input.url)input=new Request(url,input);}
    return nativeFetch.call(this,input,init);
  };
}
var NativeURL=window.URL;
if(NativeURL){
  window.URL=class extends NativeURL{constructor(url,baseUrl){super(rewrite(String(url)),baseUrl);}};
}
var nativeOpen=window.XMLHttpRequest&&XMLHttpRequest.prototype.open;
if(nativeOpen){
  XMLHttpRequest.prototype.open=function(method,url){var args=[].slice.call(arguments);args[1]=rewrite(args[1]);return nativeOpen.apply(this,args);};
}
function patch(ctor,property){
  var descriptor=ctor&&Object.getOwnPropertyDescriptor(ctor.prototype,property);
  if(!descriptor||!descriptor.set)return;
  try{Object.defineProperty(ctor.prototype,property,{configurable:descriptor.configurable,enumerable:descriptor.enumerable,get:descriptor.get,set:function(value){descriptor.set.call(this,rewrite(value));}});}catch(error){}
}
patch(window.HTMLImageElement,"src");
patch(window.HTMLMediaElement,"src");
patch(window.HTMLScriptElement,"src");
patch(window.HTMLLinkElement,"href");
var NativeAudio=window.Audio;
if(NativeAudio){
  window.Audio=function(src){return new NativeAudio(src===undefined?undefined:rewrite(src));};
  window.Audio.prototype=NativeAudio.prototype;
}
})();<\\/script>`;
}

function rewritePlaytestHtml(html: string, base: string): string {
  let output = html.replace(
    /(\b(?:src|href|poster|data-src)=)(["'])(\/[^"']*)\2/gi,
    (_match, attribute: string, quote: string, value: string) =>
      `${attribute}${quote}${rewritePlaytestUrl(value, base)}${quote}`,
  );
  output = rewritePlaytestCss(output, base);
  if (!/<base\s/i.test(output)) {
    output = /<head[^>]*>/i.test(output)
      ? output.replace(/<head([^>]*)>/i, `<head$1><base href="${base}">`)
      : `<base href="${base}">${output}`;
  }
  const shim = playtestRuntimeShim(base);
  output = /<\/head>/i.test(output)
    ? output.replace(/<\/head>/i, `${shim}</head>`)
    : `${shim}${output}`;
  return output;
}

function servePlaytestFile(
  request: IncomingMessage,
  response: ServerResponse,
  file: string,
  relativePath: string,
): void {
  const extension = extname(file).toLowerCase();
  if (extension !== '.html' && extension !== '.css') {
    serveFile(request, response, file, false);
    return;
  }
  const directory = relativePath.replace(/\\/g, '/').replace(/[^/]+$/, '');
  const content = extension === '.html'
    ? rewritePlaytestHtml(
        readFileSync(file, 'utf8'),
        `/play/${directory}`,
      )
    : rewritePlaytestCss(readFileSync(file, 'utf8'));
  const type = extension === '.html'
    ? 'text/html; charset=utf-8'
    : 'text/css; charset=utf-8';
  response.writeHead(200, {
    'content-type': type,
    'content-length': Buffer.byteLength(content),
    'cache-control': 'no-store',
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  response.end(content);
}

function safeProjectFile(root: string, relativePath: string): string | undefined {
  const file = resolve(root, relativePath);
  const prefix = resolve(root);
  return file === prefix || file.startsWith(`${prefix}${requireSeparator()}`) ? file : undefined;
}

function requireSeparator(): string {
  return process.platform === 'win32' ? '\\' : '/';
}

function detectGodotWebBuild(root: string): string | undefined {
  for (const relativePath of ['build/web/index.html', 'builds/web/index.html', 'web/index.html']) {
    const file = join(root, relativePath);
    if (existsSync(file) && statSync(file).isFile()) {
      return dirname(file);
    }
  }
  return undefined;
}

function detectUnityPlayer(root: string): string | undefined {
  const directories = [
    join(root, 'Builds', 'Windows'),
    join(root, 'Builds'),
    join(root, 'Build'),
  ];
  for (const directory of directories) {
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.includes('crashhandler')) continue;
      if (!lower.endsWith('.exe') && !lower.endsWith('.x86_64')) continue;
      return join(directory, entry.name);
    }
  }
  return undefined;
}

/**
 * 没显式给 `--workspace` 时，工作区默认取"项目目录的父目录"——因为工作区是
 * "装项目的文件夹"。但仓库直接放在盘符根下时（`F:\game-dream`），父目录是 `F:\`，
 * 它不是工作区，是个盘符：设置会写到 `F:\.gamedream`，表现成"设置页永远是空的"。
 * 盘符根（或 `/`）当父目录时，退回到项目目录自己。
 */
export function resolveWorkspaceDir(projectDir: string, explicit?: string): string {
  const root = resolve(projectDir);
  if (explicit) return resolve(explicit);
  const parent = dirname(root);
  return parent === dirname(parent) ? root : parent;
}

export interface StudioLock {
  pid: number;
  port: number;
  url: string;
  projectDir: string;
  workspaceDir: string;
  startedAt: string;
}

function lockFile(workspaceDir: string): string {
  return join(workspaceDir, '.gamedream', 'studio', 'server.json');
}

/** 上一次运行留下的锁；进程没了就当没有（崩过之后不会把它自己挡在门外）。 */
export function readStudioLock(workspaceDir: string): StudioLock | undefined {
  const file = lockFile(workspaceDir);
  if (!existsSync(file)) return undefined;
  let lock: StudioLock;
  try {
    lock = JSON.parse(readFileSync(file, 'utf8')) as StudioLock;
  } catch {
    return undefined;
  }
  if (!lock?.pid || !lock.url) return undefined;
  if (lock.pid === process.pid) return lock;
  try {
    process.kill(lock.pid, 0);
  } catch {
    return undefined;
  }
  return lock;
}

/**
 * 从项目目录往上找：是不是已经有一个 Studio 在这个工作区跑着。
 * 一个工作区只该有一个实例——多开会让"设置写在哪个文件里"变成猜谜，
 * 也会让同一个项目被两个进程同时改。
 */
export function findRunningStudio(projectDir: string): StudioLock | undefined {
  let dir = resolve(projectDir);
  for (let depth = 0; depth < 16; depth += 1) {
    const found = readStudioLock(dir);
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function writeStudioLock(workspaceDir: string, lock: StudioLock): void {
  const file = lockFile(workspaceDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
}

function clearStudioLock(workspaceDir: string, port: number): void {
  const lock = readStudioLock(workspaceDir);
  if (lock && lock.port !== port) return;
  try {
    rmSync(lockFile(workspaceDir), { force: true });
  } catch {
    // 锁清不掉不该把退出流程弄崩
  }
}

/**
 * 项目实例的端口：按项目路径算一个稳定值（51000 起），同一工程每次打开都是同一个地址。
 * 不直接复用 4173：主实例是"工作区/项目列表"，项目实例是"这个工程的工作台"。
 */
export function projectInstancePort(projectPath: string): number {
  let hash = 0;
  for (let index = 0; index < projectPath.length; index += 1) {
    hash = (hash * 31 + projectPath.charCodeAt(index)) >>> 0;
  }
  return 51_000 + (hash % 8_000);
}

export async function startStudioServer(options: StudioServerOptions): Promise<StudioServerHandle> {
  const root = resolve(options.projectDir);
  if (!existsSync(root)) throw new Error(`project directory not found: ${root}`);
  const workspaceDir = resolveWorkspaceDir(
    root,
    options.workspaceDir ?? process.env.GAMEDREAM_WORKSPACE,
  );
  const host = options.host ?? process.env.STUDIO_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.STUDIO_PORT ?? 4173);
  let settings = loadStudioSettings(workspaceDir);
  if (options.comfyui?.url || options.comfyui?.workflow) {
    settings = {
      ...settings,
      image: {
        url: options.comfyui?.url ?? settings.image.url,
        workflow: options.comfyui?.workflow ?? settings.image.workflow,
        workflowsDir: settings.image.workflowsDir,
      },
    };
  }
  const generatedDir = join(root, '.gamedream', 'studio', 'generated');
  /** 场景素材生成任务（缺口补图）：页面按 id 轮询进度 */
  const artTasks = new Map<string, ArtworkGenerateState>();
  const projectWorkflows = join(root, '.gamedream', 'studio', 'workflows');
  const createWorkflowRunner = (current: StudioSettings): ComfyWorkflowRunner => {
    const workspaceWorkflows = current.image.workflowsDir
      ? resolve(workspaceDir, current.image.workflowsDir)
      : join(workspaceDir, '.gamedream', 'studio', 'workflows');
    const registry = new WorkflowRegistry({
      dirs: [projectWorkflows, workspaceWorkflows],
      legacyWorkflow: current.image.workflow,
    });
    return new ComfyWorkflowRunner(
      current.image.url,
      registry,
      generatedDir,
      root,
    );
  };
  let comfyui: ComfyUiConfig = {
    url: settings.image.url,
    workflow: settings.image.workflow,
    workflowsDir: settings.image.workflowsDir,
  };
  let runner = createWorkflowRunner(settings);

  /**
   * 生成一张场景素材并等它落盘。
   *
   * 画布那条路是"发任务、前端轮询"，这里要的是**一个文件**（要裁/要写进 kit 目录），
   * 所以就地等。串行是刻意的：ComfyUI 单队列，并发只会让每张都变慢，
   * 而"第 3/7 张"这种进度如实报出来更有用。
   */
  const generateSceneArtwork = async (prompt: string, transparent = true): Promise<string | null> => {
    // 地形瓦片**不能**透明：地面铺出来会漏出底色，一条条半透明的缝比没图还难看
    const [job] = runner.startBatch(prompt, transparent, 1, undefined, { width: 768, height: 768, steps: 25 });
    if (!job) throw new Error('任务没起来');
    const file = join(generatedDir, `${job.id}.png`);
    const deadline = Date.now() + 4 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const state = runner.getJob(job.id);
      if (!state) return null;
      if (state.status === 'done') return existsSync(file) ? file : null;
      if (state.status === 'error') throw new Error(state.error ?? '生成失败');
    }
    throw new Error('生成超时（4 分钟）');
  };
  let audioRunner = new ComfyAudioRunner(
    comfyui.url,
    generatedDir,
    root,
  );
  const cliEntry = options.cliEntry ?? process.env.GAMEDREAM_CLI;
  let agentEnv = studioEnv(settings);
  syncBuildAssets(root);
  const agent = new AgentManager({
    root,
    cliEntry,
    env: agentEnv,
    provider: settings.model.provider,
    /**
     * 一轮结束把需求状态收回来。
     *
     * 之前失败之后请求永远停在 running：页头一直写"进行中"，而实际上进程早就退了——
     * 这是"到底还在不在跑"最直接的误导来源。
     */
    onBatchEnd: (batch) => {
      if (!batch.requestId) return;
      try {
        const record = loadRequest(root, batch.requestId);
        if (!record || record.status !== 'running') return;
        // 成功等用户点"接受"，失败/停止/超预算都退回待办
        if (batch.status === 'finished') return;
        setRequestStatus(root, batch.requestId, 'open');
      } catch {
        // 对账失败不影响批次收尾
      }
    },
  });
  const assetAgent = new AssetAgentManager({
    root,
    getRunner: () => runner,
    getSettings: () => settings,
    workflowsDir: projectWorkflows,
    generatedDir,
    maxSteps: 16,
  });
  const runtime: StudioRuntime = {
    root,
    getSettings: () => settings,
    getEnv: () => agentEnv,
    getComfyui: () => comfyui,
    getRunner: () => runner,
    getAudioRunner: () => audioRunner,
    getAssetAgent: () => assetAgent,
    artTasks,
    generateSceneArtwork,
  };
  const applySettings = (next: StudioSettings): void => {
    settings = next;
    agentEnv = studioEnv(settings);
    comfyui = {
      url: settings.image.url,
      workflow: settings.image.workflow,
      workflowsDir: settings.image.workflowsDir,
    };
    runner = createWorkflowRunner(settings);
    audioRunner = new ComfyAudioRunner(comfyui.url, generatedDir, root);
    agent.setEnv(agentEnv);
    agent.setDefaultProvider(settings.model.provider);
  };
  const childServers = new Set<StudioServerHandle>();
  /**
   * 已打开的项目实例，按项目路径去重。
   * 以前每点一次「打开」就起一个新的随机端口实例：同一条命令刷两次，
   * 地址从 51168 变 51204，书签、截图复现、浏览器标签全对不上。
   */
  const childByProject = new Map<string, StudioServerHandle>();
  const sseClients = new Set<ServerResponse>();
  const sseSequence = { value: 0 };
  let playtestChild: ReturnType<typeof spawn> | undefined;
  const stopPlaytest = () => {
    if (!playtestChild?.pid) return;
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(playtestChild.pid), '/t', '/f'], { windowsHide: true });
    } else {
      playtestChild.kill('SIGTERM');
    }
    playtestChild = undefined;
  };

  /**
   * 打开一个项目：同路径复用已有实例，端口按路径哈希固定。
   * 以前每次点「打开」都是新的随机端口（51168 → 51204），地址对不上，
   * 书签和复现都失效；现在同一工程永远同一个地址。
   */
  const openProjectInstance = async (projectPath: string): Promise<string> => {
    const key = resolve(projectPath).toLowerCase();
    const opened = childByProject.get(key);
    if (opened) return opened.url;
    const base = projectInstancePort(key);
    let child: StudioServerHandle | undefined;
    for (let offset = 0; offset < 12 && !child; offset += 1) {
      try {
        child = await startStudioServer({
          projectDir: projectPath,
          workspaceDir,
          host,
          port: base + offset,
          cliEntry,
          lock: false,
        });
      } catch (error) {
        // 端口被别的进程占了就试下一个，其余错误照旧抛
        if (!/EADDRINUSE|address already in use/i.test((error as Error).message)) {
          throw error;
        }
      }
    }
    if (!child) throw new Error(`no free port for project instance: ${projectPath}`);
    childServers.add(child);
    childByProject.set(key, child);
    return child.url;
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://${host}`);
      const pathname = decodeURIComponent(url.pathname);

      if (pathname.startsWith('/api/')) {
        try {
          assertTrustedMutation(request);
        } catch (error) {
          if (error instanceof HttpSecurityError) {
            json(response, error.status, { error: error.message });
            return;
          }
          throw error;
        }
        if (
          pathname === '/api/dialog'
          || pathname.startsWith('/api/settings')
          || pathname.startsWith('/api/projects')
        ) {
          await handleWorkspaceApi(request, response, pathname, {
            workspaceDir,
            root,
            runtime,
            cliEntry,
            host,
            applySettings,
            openDialog: options.openDialog ?? pickPath,
            openProject: openProjectInstance,
          });
          return;
        }
        await handleApi(
          request,
          response,
          pathname,
          runtime,
          cliEntry,
          agent,
          sseClients,
          sseSequence,
          stopPlaytest,
          (child) => { playtestChild = child; },
        );
        return;
      }

      if (pathname === '/play' || pathname.startsWith('/play/')) {
        const playRoot =
          detectEngine(root) === 'godot' ? detectGodotWebBuild(root) ?? root : root;
        const relativePath = pathname === '/play' || pathname === '/play/'
          ? 'index.html'
          : pathname.slice('/play/'.length);
        if (isSensitiveRelativePath(relativePath)) {
          response.writeHead(404);
          response.end('Playtest build not found');
          return;
        }
        const file = safeProjectFile(playRoot, relativePath);
        if (!file || !existsSync(file) || !statSync(file).isFile()) {
          const indexFile = file && existsSync(file) && statSync(file).isDirectory()
            ? safeProjectFile(playRoot, join(relativePath, 'index.html'))
            : undefined;
          if (!indexFile || !existsSync(indexFile) || !statSync(indexFile).isFile()) {
            response.writeHead(404);
            response.end('Playtest build not found');
            return;
          }
          servePlaytestFile(request, response, indexFile, join(relativePath, 'index.html'));
          return;
        }
        servePlaytestFile(request, response, file, relativePath);
        return;
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405);
        response.end('Method not allowed');
        return;
      }
      // 稳定入口：/p?path=... 保证项目实例已开，然后 302 过去。
      // 项目实例的端口按路径哈希（打开过就固定），这里再给一个不依赖端口的书签。
      if (pathname === '/p') {
        const target = url.searchParams.get('path');
        if (!target) {
          response.writeHead(400);
          response.end('missing ?path=');
          return;
        }
        const projectPath = isAbsolute(target) ? resolve(target) : resolve(root, target);
        if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
          response.writeHead(404);
          response.end('project not found');
          return;
        }
        try {
          const childUrl = await openProjectInstance(projectPath);
          response.writeHead(302, { location: childUrl });
          response.end();
        } catch (error) {
          response.writeHead(500);
          response.end((error as Error).message);
        }
        return;
      }

      // 单页应用：三条路由都返回同一份 app/index.html，由前端路由渲染。
      // 旧的多页实现已删除，/legacy/* 只是给旧书签一个回落。
      if (pathname === '/legacy' || pathname.startsWith('/legacy/')) {
        response.writeHead(302, { location: pathname.replace('/legacy', '') || '/' });
        response.end();
        return;
      }
      const SPA_ROUTES = new Set([
        '/', '/assets', '/assets/', '/library', '/library/',
        '/projects', '/projects/',
        '/scenes', '/scenes/', '/scenes/insights', '/scenes/insights/',
        '/settings', '/settings/', '/studio',
      ]);
      const relativePath = SPA_ROUTES.has(pathname)
        ? 'app/index.html'
        : pathname.replace(/^\/+/, '');
      const publicRoot = resolve(PUBLIC_DIR);
      const file = resolve(publicRoot, relativePath);
      if (
        !file.startsWith(`${publicRoot}${requireSeparator()}`)
        || !existsSync(file)
        || !statSync(file).isFile()
      ) {
        response.writeHead(404);
        response.end('Not found');
        return;
      }
      serveFile(request, response, file, !relativePath.endsWith('.html'));
    } catch (error) {
      if (!response.headersSent) json(response, 500, { error: (error as Error).message });
      else response.end();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${actualPort}`;
  const useLock = options.lock === true;
  if (useLock) {
    writeStudioLock(workspaceDir, {
      pid: process.pid,
      port: actualPort,
      url,
      projectDir: root,
      workspaceDir,
      startedAt: new Date().toISOString(),
    });
  }
  return {
    url,
    port: actualPort,
    close: () => new Promise((resolveClose, rejectClose) => {
      if (useLock) clearStudioLock(workspaceDir, actualPort);
      stopPlaytest();
      agent.close();
      for (const run of assetAgent.list()) {
        if (run.status === 'running') assetAgent.cancel(run.id);
      }
      for (const child of childServers) {
        void child.close();
      }
      for (const client of sseClients) {
        if (!client.writableEnded) client.end();
      }
      sseClients.clear();
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    }),
  };
}

async function executeWebVisual(
  root: string,
  cliEntry: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VerifyRun> {
  if (!cliEntry) throw new Error('verification CLI entry is not configured');
  const started = Date.now();
  const screenshotOut = join(root, 'game', 'screenshots', 'screenshot.png');
  const run = await new Promise<VerifyRun>((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      [
        resolve(cliEntry),
        'web',
        'verify',
        '--path',
        root,
        '--visual',
        '--screenshot-out',
        screenshotOut,
        '--json',
      ],
      {
        cwd: root,
        env: { ...process.env, ...env },
        windowsHide: true,
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error('web visual verification timed out after 120s'));
    }, 120_000);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      let report: {
        passed?: boolean;
        message?: string;
        visual?: { passed?: boolean; message?: string; imagePath?: string };
      } = {};
      try {
        report = JSON.parse(stdout.trim()) as typeof report;
      } catch {
        // The CLI may fail before printing JSON.
      }
      const visual = report.visual;
      const gates = {
        G1: {
          status: visual ? 'pass' as const : 'fail' as const,
          message: visual ? undefined : report.message,
        },
        G6: {
          status: visual?.passed ? 'pass' as const : 'fail' as const,
          message: visual?.passed
            ? visual.imagePath
            : visual?.message ?? report.message ?? `exit ${code ?? 'unknown'}`,
        },
      };
      resolveRun({
        id: runId(),
        createdAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        engine: 'present',
        gates,
        ok: report.passed === true,
        output: `${stdout}\n${stderr}`.trim().slice(-4000) || `exit ${code ?? 'unknown'}`,
      });
    });
  });
  appendRun(root, run);
  return run;
}

async function executePlaytestVisual(
  root: string,
  cliEntry: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VerifyRun> {
  const engine = detectEngine(root);
  if (engine === 'web' && existsSync(join(root, 'index.html'))) {
    return executeWebVisual(root, cliEntry, env);
  }
  if (engine === 'godot') {
    return executeVerify(
      root,
      cliEntry,
      true,
      env,
      env.OPENAI_API_KEY ? 'openai' : undefined,
    );
  }
  throw new Error('Visual playtest review is supported for Web and Godot projects with a CLI entry.');
}

async function executeVerify(
  root: string,
  cliEntry: string | undefined,
  visual: boolean,
  env: NodeJS.ProcessEnv = process.env,
  vision?: 'fake' | 'openai',
): Promise<VerifyRun> {
  if (!cliEntry) throw new Error('verification CLI entry is not configured');
  const started = Date.now();
  const run = await new Promise<VerifyRun>((resolveRun, rejectRun) => {
    const args = [resolve(cliEntry), 'verify', '--path', root, '--json'];
    if (visual) args.push('--visual');
    if (vision) args.push('--vision', vision);
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error('verification timed out after 120s'));
    }, 120_000);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      let report: {
        gates?: Record<string, { status: 'pass' | 'fail' | 'skip'; message?: string }>;
        engine?: 'present' | 'missing';
      } = {};
      try {
        report = JSON.parse(stdout.trim()) as typeof report;
      } catch {
        // The report may be empty when the CLI failed before producing JSON.
      }
      const gates = report.gates ?? {};
      const result: VerifyRun = {
        id: runId(),
        createdAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        engine: report.engine ?? 'missing',
        gates,
        ok: Boolean(report.gates)
          && Object.values(gates).every((gate) => gate.status === 'pass'),
        output: `${stdout}\n${stderr}`.trim().slice(-4000) || `exit ${code ?? 'unknown'}`,
      };
      resolveRun(result);
    });
  });
  appendRun(root, run);
  return run;
}

function detectGodotPlaytest(env: NodeJS.ProcessEnv = process.env): {
  available: boolean;
  bin: string;
  version?: string;
} {
  const candidates = [env.GODOT_BIN, 'godot', 'godot4'].filter(Boolean) as string[];
  for (const bin of candidates) {
    if (!isSafeGodotBin(bin)) continue;
    const result = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const version = String(result.stdout ?? '').trim().split(/\r?\n/)[0] ?? '';
    if (result.status === 0 && /^4\./.test(version)) {
      return { available: true, bin, version };
    }
  }
  return { available: false, bin: candidates[0] ?? 'godot' };
}

interface WorkspaceApiContext {
  workspaceDir: string;
  root: string;
  runtime: StudioRuntime;
  cliEntry?: string;
  host: string;
  applySettings: (settings: StudioSettings) => void;
  openProject: (projectPath: string) => Promise<string>;
  openDialog: (request: DialogRequest) => Promise<string | undefined>;
}

async function handleWorkspaceApi(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  context: WorkspaceApiContext,
): Promise<void> {
  const method = request.method ?? 'GET';
  if (method === 'POST' && pathname === '/api/dialog') {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      json(response, 403, { error: 'native path picker is available on localhost only' });
      return;
    }
    try {
      const body = (await readJson(request)) as {
        kind?: unknown;
        title?: unknown;
        filter?: unknown;
      };
      const selected = await context.openDialog({
        kind: body.kind === 'folder' ? 'folder' : 'file',
        title: typeof body.title === 'string' ? body.title : undefined,
        filter: typeof body.filter === 'string' ? body.filter : undefined,
      });
      json(response, 200, { path: selected ?? null });
    } catch (error) {
      json(response, 501, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/settings') {
    json(response, 200, {
      settings: publicStudioSettings(context.runtime.getSettings()),
      workspace: context.workspaceDir,
      // 设置是**按工作区**存的，页面得能说清"你改的是哪个文件"，否则
      // 换个工作区就看起来"技能/MCP 全是空的"。
      settingsFile: settingsPath(context.workspaceDir),
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/settings') {
    try {
      const body = (await readJson(request)) as {
        model?: Partial<StudioSettings['model']>;
        image?: Partial<StudioSettings['image']>;
        engines?: Partial<StudioSettings['engines']>;
        agent?: Partial<StudioSettings['agent']>;
      };
      const next = saveStudioSettings(
        context.workspaceDir,
        context.runtime.getSettings(),
        body,
      );
      context.applySettings(next);
      json(response, 200, {
        settings: publicStudioSettings(next),
        workspace: context.workspaceDir,
        settingsFile: settingsPath(context.workspaceDir),
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/projects') {
    // 项目根可以和仓库不在一处（比如工程都堆在 F://test）
    const projectsRoot = context.runtime.getSettings().projects.root;
    const roots = [context.workspaceDir, projectsRoot ? resolve(projectsRoot) : ''];
    const projects = listProjects(roots, [
      context.root,
      ...readRecentProjects(context.workspaceDir),
    ]);
    json(response, 200, {
      workspace: context.workspaceDir,
      projectsRoot: projectsRoot || context.workspaceDir,
      current: context.root,
      projects,
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/projects') {
    try {
      const body = (await readJson(request)) as {
        name?: unknown;
        prompt?: unknown;
        provider?: unknown;
        engine?: unknown;
        dir?: unknown;
      };
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const requestedName = typeof body.name === 'string' ? body.name.trim() : '';
      const engine: ProjectEngine = body.engine === 'unity' || body.engine === 'web'
        ? body.engine
        : 'godot';
      // 目录名就是文件夹名：中文名必须能用（以前强行 slug 成 a-z0-9，
      // 「无法编辑」会被转成空串，然后报一句看不懂的 name is required）。
      const rawName = requestedName
        || (typeof body.dir === 'string' && body.dir.trim()
          ? basename(resolve(body.dir.trim()))
          : '')
        || `project-${Date.now().toString(36)}`;
      const name = rawName
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/^[.\s-]+|[.\s-]+$/g, '')
        .slice(0, 60);
      if (!name) throw new Error('项目名不能全是空格或非法字符');
      // 目录可以指定到工作区外（绝对路径），不指定就落在 <workspace>/<name>。
      const requestedDir = typeof body.dir === 'string' ? body.dir.trim() : '';
      const projectsRoot = context.runtime.getSettings().projects.root;
      const baseDir = projectsRoot ? resolve(projectsRoot) : resolve(context.workspaceDir);
      const projectPath = requestedDir
        ? resolve(context.workspaceDir, requestedDir)
        : resolve(baseDir, name);
      if (
        requestedDir
        && !isAbsolute(requestedDir)
        && !projectPath.startsWith(`${resolve(context.workspaceDir)}${requireSeparator()}`)
      ) {
        throw new Error('project path escapes workspace');
      }

      // 非 Godot 引擎没有脚手架模板：只在指定位置初始化一个可用工程壳，
      // 内容留给项目 agent，不假装已经生成了游戏。
      if (engine !== 'godot' || !prompt) {
        const initialized = initializeProjectLocation({
          dir: projectPath,
          engine,
          name: requestedName || name,
        });
        rememberProject(context.workspaceDir, initialized.path);
        json(response, 201, {
          project: {
            name: initialized.name,
            path: initialized.path,
            engine: initialized.engine,
            modifiedAt: new Date().toISOString(),
          },
          files: initialized.files,
          note: engine === 'godot'
            ? '只建了空工程壳；要生成内容请给描述，或让项目 agent 接手'
            : `${engine} 工程已初始化，内容由项目 agent 生成`,
        });
        return;
      }

      if (!context.cliEntry) throw new Error('agent CLI entry is not configured');
      // 选来的空文件夹要能用：只有非空目录才算"已存在"
      if (existsSync(projectPath)) {
        const entries = readdirSync(projectPath).filter((entry) => entry !== '.gamedream');
        if (entries.length > 0) throw new Error(`project already exists: ${projectPath}`);
      }
      const settings = context.runtime.getSettings();
      const provider = body.provider === 'fake' || body.provider === 'openai'
        ? body.provider
        : settings.model.provider;
      const modules = process.env.GAMEDREAM_MODULES ?? resolve(process.cwd(), 'modules');
      const templates = process.env.GAMEDREAM_TEMPLATES ?? resolve(process.cwd(), 'templates');
      const result = spawnSync(
        process.execPath,
        [
          context.cliEntry,
          'create',
          prompt,
          '--out',
          projectPath,
          '--modules',
          modules,
          '--templates',
          templates,
          '--provider',
          provider,
          '--no-verify',
          '--json',
        ],
        {
          cwd: context.workspaceDir,
          env: { ...process.env, ...studioEnv(settings) },
          encoding: 'utf8',
          timeout: 180_000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      if (result.status !== 0) {
        throw new Error(
          (result.stderr || result.stdout || `create exited ${result.status}`).trim().slice(0, 2000),
        );
      }
      rememberProject(context.workspaceDir, projectPath);
      json(response, 201, {
        project: {
          name: projectNameForDirectory(projectPath),
          path: projectPath,
          engine: detectEngine(projectPath),
          modifiedAt: new Date().toISOString(),
        },
        output: result.stdout,
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && pathname === '/api/projects/open') {
    try {
      const body = (await readJson(request)) as { path?: unknown; engine?: unknown };
      const requested = typeof body.path === 'string' ? body.path.trim() : '';
      if (!requested) throw new Error('project path is required');
      const workspaceRoot = resolve(context.workspaceDir);
      const projectPath = isAbsolute(requested)
        ? resolve(requested)
        : resolve(workspaceRoot, requested);
      if (
        !isAbsolute(requested)
        && !projectPath.startsWith(`${workspaceRoot}${requireSeparator()}`)
      ) {
        throw new Error('project path escapes workspace');
      }
      if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
        throw new Error(`project not found: ${projectPath}`);
      }
      let engine = detectEngine(projectPath);
      const requestedEngine: ProjectEngine = body.engine === 'unity' || body.engine === 'web'
        ? body.engine
        : 'godot';
      const explicitEngine = body.engine === 'godot' || body.engine === 'unity' || body.engine === 'web';
      if (engine === 'unknown') {
        const hasSpec = existsSync(join(projectPath, 'gamedream.yaml'));
        if (explicitEngine) {
          // 用户点名了引擎：把这个文件夹声明成该引擎的项目（空目录初始化的走法）。
          writeEngineMarker(projectPath, requestedEngine, projectNameForDirectory(projectPath));
          engine = requestedEngine;
        } else if (!hasSpec) {
          // 认不出来就把选择权交回去，别猜。
          json(response, 409, {
            error: `认不出这个目录属于哪个引擎：${projectPath}`,
            needsEngine: true,
            path: projectPath,
            expected: ['project.godot', 'ProjectSettings/ProjectVersion.txt', 'index.html', 'gamedream.yaml'],
          });
          return;
        }
      }
      rememberProject(context.workspaceDir, projectPath);
      const url = await context.openProject(projectPath);
      json(response, 200, {
        url,
        project: {
          name: projectNameForDirectory(projectPath),
          path: projectPath,
          engine,
        },
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  json(response, 404, { error: `unknown workspace API route: ${method} ${pathname}` });
}

async function handleApi(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  runtime: StudioRuntime,
  cliEntry: string | undefined,
  agent: AgentManager,
  sseClients: Set<ServerResponse>,
  sseSequence: { value: number },
  stopPlaytest: () => void,
  setPlaytestChild: (child: ReturnType<typeof spawn>) => void,
): Promise<void> {
  const method = request.method ?? 'GET';
  const root = runtime.root;
  const runner = runtime.getRunner();
  const audioRunner = runtime.getAudioRunner();
  const comfyui = runtime.getComfyui();
  const studioEnvironment = runtime.getEnv();

  if (method === 'POST' && pathname === '/api/game/shot') {
    // 产物看得见：跑一次游戏并截一帧，落到 <root>/game/screenshots/screenshot.png。
    // 这是产品本来就有的截图能力（verify 的 G6 用它），只是 Studio 之前没露出来。
    const godot = detectGodotPlaytest(studioEnvironment);
    if (!godot.available) {
      json(response, 503, { error: 'Godot 4.4+ not found. Set GODOT_BIN in settings.' });
      return;
    }
    const version = String(godot.version ?? '4.0').split('.');
    const installation = {
      bin: godot.bin,
      version: String(godot.version ?? '4.0'),
      major: Number(version[0]) || 4,
      minor: Number(version[1]) || 0,
    };
    const outPath = join(root, 'game', 'screenshots', 'screenshot.png');
    try {
      const shot = await runScreenshot(root, installation, { outPath });
      if (!shot.imagePath) {
        json(response, 200, {
          ok: false,
          error: (shot.stderr || shot.stdout || 'screenshot failed').slice(0, 600),
        });
        return;
      }
      json(response, 200, {
        ok: true,
        at: new Date().toISOString(),
        bytes: statSync(shot.imagePath).size,
        metrics: shot.metrics,
      });
    } catch (error) {
      json(response, 500, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/game/shot/meta') {
    const file = join(root, 'game', 'screenshots', 'screenshot.png');
    if (!existsSync(file)) {
      json(response, 200, { available: false });
      return;
    }
    const info = statSync(file);
    json(response, 200, { available: true, at: info.mtime.toISOString(), bytes: info.size });
    return;
  }

  if (method === 'GET' && pathname === '/api/game/shot') {
    const file = join(root, 'game', 'screenshots', 'screenshot.png');
    if (!existsSync(file)) {
      json(response, 200, { available: false });
      return;
    }
    const info = statSync(file);
    response.writeHead(200, {
      'content-type': 'image/png',
      'content-length': info.size,
      'cache-control': 'no-store',
      'x-shot-at': info.mtime.toISOString(),
    });
    createReadStream(file).pipe(response);
    return;
  }

  if (method === 'GET' && pathname === '/api/playtest/capabilities') {
    const engine = detectEngine(root);
    const godot = detectGodotPlaytest(studioEnvironment);
    const godotWeb = detectGodotWebBuild(root);
    const unityPlayer = detectUnityPlayer(root);
    json(response, 200, {
      engine,
      web: {
        available: existsSync(join(root, 'index.html')),
        url: '/play/',
      },
      godot: {
        available: godot.available,
        web: { available: Boolean(godotWeb), url: '/play/' },
        bin: godot.bin,
        version: godot.version,
      },
      unity: {
        available: Boolean(unityPlayer),
        player: unityPlayer ? relative(root, unityPlayer).split('\\').join('/') : undefined,
      },
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/playtest/start') {
    const engine = detectEngine(root);
    if (engine === 'web' && existsSync(join(root, 'index.html'))) {
      json(response, 200, { mode: 'iframe', url: '/play/' });
      return;
    }
    if (engine === 'godot') {
      const webBuild = detectGodotWebBuild(root);
      if (webBuild) {
        json(response, 200, { mode: 'iframe', url: '/play/' });
        return;
      }
      const godot = detectGodotPlaytest(studioEnvironment);
      if (!godot.available) {
        json(response, 503, {
          error: 'Godot 4.4+ not found. Set GODOT_BIN or add godot to PATH.',
        });
        return;
      }
      stopPlaytest();
      const child = spawn(godot.bin, ['--path', root], {
        cwd: root,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env: { ...process.env, ...studioEnvironment },
      });
      child.unref();
      setPlaytestChild(child);
      json(response, 200, {
        mode: 'external',
        pid: child.pid,
        bin: godot.bin,
        message: 'Godot playtest launched in a separate window.',
      });
      return;
    }
    if (engine === 'unity') {
      const player = detectUnityPlayer(root);
      if (!player) {
        json(response, 503, {
          error: 'Unity player build not found. Build the project first (Builds/Windows/*.exe).',
        });
        return;
      }
      stopPlaytest();
      const child = spawn(player, [], {
        cwd: dirname(player),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      setPlaytestChild(child);
      json(response, 200, {
        mode: 'external',
        pid: child.pid,
        bin: player,
        message: 'Unity playtest launched in a separate window.',
      });
      return;
    }
    json(response, 400, { error: 'No playable web or Godot project detected in this directory.' });
    return;
  }

  if (method === 'POST' && pathname === '/api/playtest/stop') {
    stopPlaytest();
    json(response, 200, { stopped: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/playtest/visual') {
    try {
      const run = await executePlaytestVisual(root, cliEntry, studioEnvironment);
      json(response, 200, { run });
    } catch (error) {
      json(response, 503, { error: (error as Error).message });
    }
    return;
  }

  const assetAgent = runtime.getAssetAgent();
  if (method === 'GET' && pathname === '/api/asset-agent') {
    json(response, 200, { runs: assetAgent.list() });
    return;
  }
  if (method === 'POST' && pathname === '/api/asset-agent/start') {
    try {
      const body = (await readJson(request)) as { prompt?: unknown };
      const run = assetAgent.start(typeof body.prompt === 'string' ? body.prompt : '');
      json(response, 202, { run });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }
  const assetRunMatch = pathname.match(/^\/api\/asset-agent\/([^/]+)$/);
  if (assetRunMatch) {
    if (method === 'GET') {
      const run = assetAgent.get(assetRunMatch[1]);
      if (!run) {
        json(response, 404, { error: 'asset agent run not found' });
        return;
      }
      json(response, 200, { run });
      return;
    }
  }
  const assetCancelMatch = pathname.match(/^\/api\/asset-agent\/([^/]+)\/cancel$/);
  if (method === 'POST' && assetCancelMatch) {
    try {
      json(response, 200, { run: assetAgent.cancel(assetCancelMatch[1]) });
    } catch (error) {
      json(response, 404, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/agent/events') {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = () => {
      if (response.writableEnded) return;
      sseSequence.value += 1;
      response.write(
        `id: ${sseSequence.value}\nretry: 1500\nevent: snapshot\ndata: ${JSON.stringify(agent.list())}\n\n`,
      );
    };
    send();
    const unsubscribe = agent.subscribe(send);
    const heartbeat = setInterval(() => {
      if (!response.writableEnded) response.write(': ping\n\n');
    }, 15_000);
    sseClients.add(response);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      sseClients.delete(response);
    };
    request.once('close', cleanup);
    request.once('aborted', cleanup);
    response.once('close', cleanup);
    return;
  }

  if (method === 'GET' && pathname === '/api/agent/policy') {
    json(response, 200, {
      policy: agent.getPolicy(),
      availableTools: AGENT_POLICY_TOOLS,
      source: '.gamedream/studio/agent-policy.json',
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/agent/policy') {
    try {
      const body = (await readJson(request)) as {
        tool?: unknown;
        mode?: unknown;
        default?: unknown;
      };
      const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
      const mode = body.mode;
      if ((!tool && body.default !== true) || (mode !== 'allow' && mode !== 'ask' && mode !== 'deny')) {
        json(response, 400, { error: 'tool (or default) and mode allow|ask|deny are required' });
        return;
      }
      json(response, 200, {
        policy: body.default === true
          ? agent.updateDefaultPolicy(mode)
          : agent.updatePolicy(tool, mode),
        availableTools: AGENT_POLICY_TOOLS,
        source: '.gamedream/studio/agent-policy.json',
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && pathname === '/api/agent/policy/rules') {
    try {
      const body = (await readJson(request)) as {
        tool?: unknown;
        mode?: unknown;
        arg?: unknown;
        prefix?: unknown;
        reason?: unknown;
      };
      if (typeof body.tool !== 'string' || (body.mode !== 'allow' && body.mode !== 'ask' && body.mode !== 'deny')) {
        json(response, 400, { error: 'tool and mode allow|ask|deny are required' });
        return;
      }
      json(response, 200, {
        policy: agent.addPolicyRule({
          tool: body.tool,
          mode: body.mode,
          arg: typeof body.arg === 'string' ? body.arg : undefined,
          prefix: typeof body.prefix === 'string' ? body.prefix : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        }),
        availableTools: AGENT_POLICY_TOOLS,
        source: '.gamedream/studio/agent-policy.json',
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const policyRuleMatch = pathname.match(/^\/api\/agent\/policy\/rules\/(\d+)$/);
  if (method === 'DELETE' && policyRuleMatch) {
    try {
      json(response, 200, {
        policy: agent.removePolicyRule(Number(policyRuleMatch[1])),
        availableTools: AGENT_POLICY_TOOLS,
        source: '.gamedream/studio/agent-policy.json',
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'DELETE' && pathname === '/api/agent/batches/clear') {
    try {
      json(response, 200, { removed: agent.clearFinished() });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const batchDeleteMatch = pathname.match(/^\/api\/agent\/batches\/([^/]+)$/);
  if (method === 'DELETE' && batchDeleteMatch) {
    try {
      json(response, 200, { removed: agent.deleteBatch(batchDeleteMatch[1]) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const retryMatch = pathname.match(/^\/api\/agent\/batches\/([^/]+)\/retry$/);
  if (method === 'POST' && retryMatch) {
    try {
      json(response, 202, { batch: await agent.retry(retryMatch[1]) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/agent') {
    json(response, 200, agent.list());
    return;
  }

  if (method === 'GET' && pathname === '/api/agent/metrics') {
    // 执行分析：和 `gamedream report` 同一套口径，界面和命令行不能各算各的
    const params = new URL(request.url ?? '/', 'http://localhost').searchParams;
    const requestId = params.get('request') ?? undefined;
    const limitRaw = params.get('limit');
    const limit = limitRaw ? Number(limitRaw) : undefined;
    try {
      const metrics = collectAgentMetrics(root, {
        ...(requestId ? { requestId } : {}),
        ...(limit && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
      });
      json(response, 200, { metrics, findings: diagnoseAgentMetrics(metrics) });
    } catch (error) {
      json(response, 500, { error: (error as Error).message });
    }
    return;
  }

  const agentBatchMatch = pathname.match(/^\/api\/agent\/batches\/([^/]+)$/);
  if (method === 'GET' && agentBatchMatch) {
    const batch = agent.get(agentBatchMatch[1]);
    if (!batch) {
      json(response, 404, { error: 'agent batch not found' });
      return;
    }
    json(response, 200, { batch });
    return;
  }

  if (method === 'POST' && pathname === '/api/agent/start') {
    try {
      const body = (await readJson(request)) as {
        prompt?: unknown;
        provider?: unknown;
        skill?: unknown;
        maxSteps?: unknown;
        maxTokens?: unknown;
        maxPromptTokens?: unknown;
        maxCostUsd?: unknown;
        candidates?: unknown;
        resume?: unknown;
        approvalTools?: unknown;
        requestId?: unknown;
      };
      const requestId = typeof body.requestId === 'string' ? body.requestId : '';
      const batch = await agent.start({
        prompt: typeof body.prompt === 'string' ? body.prompt : '',
        ...(requestId ? { requestId } : {}),
        provider: body.provider === 'fake' ? 'fake' : 'auto',
        skill: typeof body.skill === 'string' ? body.skill : undefined,
        maxSteps: typeof body.maxSteps === 'number' ? body.maxSteps : undefined,
        maxTokens: typeof body.maxTokens === 'number' ? body.maxTokens : undefined,
        maxPromptTokens: typeof body.maxPromptTokens === 'number'
          ? body.maxPromptTokens
          : undefined,
        maxCostUsd: typeof body.maxCostUsd === 'number' ? body.maxCostUsd : undefined,
        candidates: typeof body.candidates === 'number' ? body.candidates : undefined,
        resume: body.resume === true,
        approvalTools: Array.isArray(body.approvalTools)
          ? body.approvalTools.map(String)
          : undefined,
      });
      if (requestId) linkBatch(root, requestId, batch.id);
      json(response, 202, { batch });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const cancelMatch = pathname.match(/^\/api\/agent\/batches\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    try {
      json(response, 200, { batch: agent.cancel(cancelMatch[1]) });
    } catch (error) {
      json(response, 404, { error: (error as Error).message });
    }
    return;
  }

  const diffMatch = pathname.match(
    /^\/api\/agent\/batches\/([^/]+)\/candidates\/([^/]+)\/diff$/,
  );
  if (method === 'GET' && diffMatch) {
    try {
      json(response, 200, { diff: agent.diff(diffMatch[1], diffMatch[2]) });
    } catch (error) {
      json(response, 404, { error: (error as Error).message });
    }
    return;
  }

  const rollbackMatch = pathname.match(/^\/api\/agent\/batches\/([^/]+)\/rollback$/);
  if (method === 'POST' && rollbackMatch) {
    try {
      json(response, 200, { batch: agent.rollback(rollbackMatch[1]) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const applyMatch = pathname.match(/^\/api\/agent\/batches\/([^/]+)\/apply$/);
  if (method === 'POST' && applyMatch) {
    try {
      const body = (await readJson(request)) as { runId?: unknown };
      const batch = agent.get(applyMatch[1]);
      if (!batch) {
        json(response, 404, { error: 'agent batch not found' });
        return;
      }
      const runId = typeof body.runId === 'string' ? body.runId : batch.selectedRunId;
      if (!runId) {
        json(response, 400, { error: 'runId is required' });
        return;
      }
      json(response, 200, { batch: agent.apply(applyMatch[1], runId) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const approvalMatch = pathname.match(
    /^\/api\/agent\/batches\/([^/]+)\/runs\/([^/]+)\/approval$/,
  );
  if (method === 'POST' && approvalMatch) {
    try {
      const body = (await readJson(request)) as {
        approvalId?: unknown;
        allowed?: unknown;
        reason?: unknown;
      };
      if (typeof body.approvalId !== 'string') {
        json(response, 400, { error: 'approvalId is required' });
        return;
      }
      const approval = agent.approve(
        approvalMatch[1],
        approvalMatch[2],
        body.approvalId,
        body.allowed === true,
        typeof body.reason === 'string' ? body.reason : undefined,
      );
      json(response, 200, { approval });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // 场景预览里的贴图：稳定 URL，浏览器直接缓存，避免把 base64 塞进 SVG
  // `<kit>/<prefab>.png` 之外还要能取 `<kit>/tiles/<terrain>.png`、`<kit>/props/<kind>.png`：
  // 预览里铺地形/道具走的是同一套素材目录，页面和引擎看到的不该是两张图
  const sceneArtMatch = pathname.match(/^\/api\/scenes\/art\/([a-z0-9-]+)\/(?:(tiles|props)\/)?([a-z0-9-]+)\.png$/);
  if (method === 'GET' && sceneArtMatch) {
    const file = join(artDir(root), sceneArtMatch[1], sceneArtMatch[2] ?? '', `${sceneArtMatch[3]}.png`);
    if (!existsSync(file)) {
      json(response, 404, { error: 'artwork not found' });
      return;
    }
    response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' });
    createReadStream(file).pipe(response);
    return;
  }

  // 素材缺口：套件里每个 prefab / 道具 / 地形各自"有还是没有"
  if (method === 'GET' && pathname === '/api/scenes/art/plan') {
    try {
      const kitId = new URL(request.url ?? '/', 'http://localhost').searchParams.get('kit') ?? undefined;
      const kit = resolveKit({ kitId });
      // 只盘点，不落盘：看一眼缺口不该悄悄往里写图（挑错了还得靠人发现）
      const plan = planKitArtwork(root, kit, {
        ...(runtime.getSettings().art.library ? { libraryDir: runtime.getSettings().art.library } : {}),
      });
      json(response, 200, { plan });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  /**
   * 缺口生成：一次一张、串行跑。
   *
   * 素材缺口是"人一看就知道要补"的东西，但不该让建场景这一步等上五分钟——
   * 所以生成是后台任务，页面按 taskId 轮询进度，跑完再重画预览。
   */
  if (pathname === '/api/scenes/art/generate') {
    if (method === 'GET') {
      const taskId = new URL(request.url ?? '/', 'http://localhost').searchParams.get('task') ?? '';
      const task = runtime.artTasks.get(taskId);
      if (!task) {
        json(response, 404, { error: 'task not found' });
        return;
      }
      json(response, 200, { task });
      return;
    }
    if (method === 'POST') {
      try {
        const body = (await readJson(request)) as { kitId?: unknown };
        const kit = resolveKit({ kitId: typeof body.kitId === 'string' ? body.kitId : undefined });
        const plan = planKitArtwork(root, kit, {
          ...(runtime.getSettings().art.library ? { libraryDir: runtime.getSettings().art.library } : {}),
          importMissing: true,
        });
        if (plan.missing === 0) {
          json(response, 200, { task: { id: 'noop', kitId: kit.id, total: 0, done: 0, status: 'done', log: [] } });
          return;
        }
        const task: ArtworkGenerateState = {
          id: `art-${Date.now().toString(36)}`,
          kitId: kit.id,
          total: plan.missing,
          done: 0,
          status: 'running',
          log: [],
        };
        runtime.artTasks.set(task.id, task);
        void generateArtwork(
          plan,
          (prompt, kind) => runtime.generateSceneArtwork(prompt, kind !== 'tile'),
          (next) => runtime.artTasks.set(next.id, { ...next }),
        );
        json(response, 202, { task });
      } catch (error) {
        json(response, 400, { error: (error as Error).message });
      }
      return;
    }
  }

  /**
   * 生成一条"接进游戏"的需求。
   *
   * 工具链不改项目的游戏代码——那是项目自己的活。这里只把该说清楚的写清楚
   * （加载哪张、怎么缩放、出生点、不能叠的东西、要打的标记），
   * 交给项目 agent 去做。`start: true` 可以顺手把这一轮跑起来。
   */
  const sceneAttachMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/attach$/);
  if (method === 'POST' && sceneAttachMatch) {
    try {
      const body = (await readJson(request)) as { start?: unknown };
      const plan = sceneAttachPrompt(root, sceneAttachMatch[1]);
      const created = createRequest(root, plan);
      let batchId: string | undefined;
      if (body.start === true) {
        const batch = await agent.start({ prompt: plan.prompt, requestId: created.id });
        batchId = batch.id;
        setRequestStatus(root, created.id, 'running');
      }
      json(response, 201, {
        request: created,
        stats: requestStats(created),
        ...(batchId ? { batchId } : {}),
      });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // 素材换过之后重画预览：存下来的 svg 不会自己变
  const sceneRerenderMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/rerender$/);
  if (method === 'POST' && sceneRerenderMatch) {
    try {
      const scene = rerenderScene(root, sceneRerenderMatch[1]);
      if (!scene) {
        json(response, 404, { error: 'scene not found' });
        return;
      }
      json(response, 200, { scene });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && pathname === '/api/scenes/art') {
    try {
      const body = (await readJson(request)) as { kitId?: unknown };
      const kit = resolveKit({ kitId: typeof body.kitId === 'string' ? body.kitId : undefined });
      const artwork = ensureArtwork(root, kit, {
        ...(runtime.getSettings().art.library ? { libraryDir: runtime.getSettings().art.library } : {}),
      });
      // 素材换了，用这个套件的场景全部重画一遍：存下来的 svg 不会自己变
      const refreshed = listScenes(root)
        .filter((summary) => loadScene(root, summary.id)?.layout.kitId === kit.id)
        .map((summary) => rerenderScene(root, summary.id))
        .filter(Boolean).length;
      json(response, 200, { artwork, refreshed });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // 素材库：索引由 `dream scene assets index` 写进 .gamedream/studio/art-index.json
  if (method === 'GET' && pathname === '/api/library') {
    const params = new URL(request.url ?? '/', 'http://localhost').searchParams;
    // 素材库目录来自设置：索引跟着库走，多个项目共用一份
    const artLibrary = runtime.getSettings().art.library;
    const state = libraryState(root, artLibrary);
    if (!state.ready) {
      json(response, 200, { library: state, sprites: [] });
      return;
    }
    const limit = Number(params.get('limit') ?? '240');
    json(response, 200, {
      library: state,
      sprites: librarySprites(root, {
        kind: params.get('kind') ?? undefined,
        text: params.get('text') ?? undefined,
        prefab: params.get('prefab') ?? undefined,
        sheet: params.get('sheet') ?? undefined,
        tileable: params.get('tileable') === '1' ? true : undefined,
        limit: Number.isFinite(limit) ? limit : 240,
      }, artLibrary),
    });
    return;
  }

  /**
   * 缩略图：`file` 允许带子目录（生成入库的图在 `ingested/` 下）。
   *
   * 这里原来写的是 `([^/]+)`，而 pathname 在上面已经 decode 过一次——于是
   * `ingested%2Fxxx.png` 变成 `ingested/xxx.png` 就匹配不上了。表现是**生成的素材
   * 一张都显示不出来**（网格里空白、点开也是空），但它们明明在索引里。
   */
  const libraryThumbMatch = pathname.match(/^\/api\/library\/thumb\/(.+)\/(\d+)\.png$/);
  if (method === 'GET' && libraryThumbMatch) {
    const png = libraryThumbnail(
      root,
      libraryThumbMatch[1],
      Number(libraryThumbMatch[2]),
      runtime.getSettings().art.library,
    );
    if (!png) {
      json(response, 404, { error: 'sprite not found' });
      return;
    }
    response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
    response.end(png);
    return;
  }

  if (method === 'POST' && pathname === '/api/library/prefab') {
    try {
      const body = (await readJson(request)) as { sheet?: unknown; index?: unknown; prefab?: unknown };
      if (typeof body.sheet !== 'string' || typeof body.index !== 'number') {
        json(response, 400, { error: 'sheet (string) and index (number) are required' });
        return;
      }
      const prefab = typeof body.prefab === 'string' && body.prefab.trim() ? body.prefab.trim() : null;
      const result = setSpritePrefab(
        root,
        { sheet: body.sheet, index: body.index, prefab },
        runtime.getSettings().art.library,
      );
      if (!result.ok) {
        json(response, 404, { error: 'sprite not found' });
        return;
      }
      json(response, 200, { sprite: result.sprite });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  /**
   * 删素材：两种粒度，别混成一个按钮。
   *
   * - `DELETE /api/library/asset`：整张**生成入库**的图（`ingested/`），连文件一起删
   * - `DELETE /api/library/sprite`：只从索引里移除这一块，图集本身不动
   *
   * 原始图集（几百块的那张）永远走 sprite 粒度：删一张图等于毁掉几百块的来源，
   * 不该由页面上的一个按钮决定。
   */
  if (method === 'DELETE' && (pathname === '/api/library/asset' || pathname === '/api/library/sprite')) {
    try {
      const body = (await readJson(request)) as { sheet?: unknown; index?: unknown };
      if (typeof body.sheet !== 'string' || !body.sheet) {
        json(response, 400, { error: 'sheet is required' });
        return;
      }
      const libraryDir = runtime.getSettings().art.library;
      if (pathname === '/api/library/asset') {
        const result = deleteLibraryAsset(root, { sheet: body.sheet }, libraryDir);
        if (!result.ok) {
          json(response, result.error?.startsWith('只删除') ? 403 : 404, { error: result.error });
          return;
        }
        json(response, 200, result);
        return;
      }
      if (typeof body.index !== 'number') {
        json(response, 400, { error: 'index (number) is required' });
        return;
      }
      const result = deleteLibrarySprite(root, { sheet: body.sheet, index: body.index }, libraryDir);
      if (!result.ok) {
        json(response, 404, { error: result.error });
        return;
      }
      json(response, 200, result);
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // 引擎场景的格子：导出时写的 tilemap.json，Godot 的 TileMapLayer 和这一页读的是同一份，
  // 所以页面上看到的就是引擎里跑的那块战场，不是另画一张示意图。
  if (method === 'GET' && (pathname === '/api/scenes/engine'
    || pathname === '/api/scenes/engine/atlas'
    || pathname === '/api/scenes/engine/file')) {
    const target = new URL(request.url ?? '/', 'http://local').searchParams.get('path') ?? '';
    if (!target || !safeProjectFile(root, target)) {
      json(response, 400, { error: 'path is required' });
      return;
    }
    const grid = readEngineTilemap(root, target);
    if (!grid) {
      json(response, 404, { error: 'no tilemap.json next to this scene (export it again)' });
      return;
    }
    if (pathname === '/api/scenes/engine/atlas') {
      serveFile(request, response, grid.atlas, true);
      return;
    }
    // 场景目录里的单个文件（art/<prefab>.png、props.png）。
    // 只允许读**这个场景目录内部**的文件——页面不该有读全盘的能力。
    if (pathname === '/api/scenes/engine/file') {
      const file = new URL(request.url ?? '/', 'http://local').searchParams.get('file') ?? '';
      const base = resolve(root, grid.dir);
      const full = resolve(base, file);
      if (!file || !(full === base || full.startsWith(`${base}${requireSeparator()}`))) {
        json(response, 400, { error: 'file must stay inside the scene dir' });
        return;
      }
      serveFile(request, response, full, true);
      return;
    }
    const overlay = readEngineOverlay(root, target);
    if (overlay) {
      const sceneDir = resolve(root, grid.dir);
      const url = (file: string): string =>
        `/api/scenes/engine/file?path=${encodeURIComponent(target)}&file=${encodeURIComponent(file)}`;
      for (const building of overlay.buildings) {
        const art = join(sceneDir, 'art', `${building.prefab}.png`);
        building.artUrl = existsSync(art) ? url(`art/${building.prefab}.png`) : null;
      }
      overlay.propsUrl = existsSync(join(sceneDir, 'props.png')) ? url('props.png') : null;
    }
    json(response, 200, {
      path: target,
      dir: grid.dir,
      tilemap: grid.tilemap,
      // 建筑/道具不在瓦片层里：只画格子会让人以为场地是空的
      overlay,
      atlasUrl: `/api/scenes/engine/atlas?path=${encodeURIComponent(target)}`,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/scenes/kits') {
    json(response, 200, { kits: sceneKits() });
    return;
  }

  if (method === 'GET' && pathname === '/api/scenes') {
    // 两类场景一起给：SceneSpec 场景是求解器产物；engineScenes 是工程自己的 .tscn。
    // 用 request run 做出来的游戏只有后者，页面上不能因此是空的。
    json(response, 200, {
      scenes: listScenes(root),
      engineScenes: listEngineScenes(root),
      engine: detectEngine(root),
    });
    return;
  }

  // badcase 看板：必须排在 /api/scenes/:id 与 /api/scenes/:id/export 之前，
  // 否则 "insights" 会被当成一个场景 id
  if (method === 'GET' && pathname === '/api/scenes/insights') {
    json(response, 200, { insights: sceneInsights(root) });
    return;
  }

  if (method === 'POST' && pathname === '/api/scenes/insights/export') {
    try {
      const body = (await readJson(request)) as { kind?: unknown; key?: unknown };
      const kind = body.kind === 'unmet' ? 'unmet' : body.kind === 'issue' ? 'issue' : null;
      if (!kind || typeof body.key !== 'string' || !body.key.trim()) {
        json(response, 400, { error: 'kind (issue|unmet) and key are required' });
        return;
      }
      json(response, 200, { export: exportBadcase(root, { kind, key: body.key.trim() }) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const sceneExportMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/export$/);
  if (method === 'POST' && sceneExportMatch) {
    try {
      const body = (await readJson(request)) as { engine?: unknown; artStyle?: unknown };
      const engine = typeof body.engine === 'string' ? body.engine : 'godot';
      if (engine !== 'godot') {
        json(response, 400, { error: `unsupported engine: ${engine}` });
        return;
      }
      const outcome = exportScene(root, sceneExportMatch[1], {
        artStyle: body.artStyle === 'tile' ? 'tile' : 'billboard',
      });
      const owner = findRequestForScene(root, sceneExportMatch[1]);
      if (owner) linkExport(root, owner.id, { dir: outcome.dir, files: outcome.files });
      json(response, 200, outcome);
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const sceneEditMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/edit$/);
  if (method === 'POST' && sceneEditMatch) {
    /**
     * 人手动改布局：挪建筑 / 转门。
     *
     * 只做几何校验（出界、压房子、压城墙、压水），不重跑导航——`walkable` 是求解时的
     * 栅格产物，从持久化的 layout 反推会得出比真实更乐观的结论。所以场景会被标上
     * `edited`，界面上那个"通过"要显示成"校验已过期"。
     */
    try {
      const body = (await readJson(request)) as {
        op?: unknown;
        buildingId?: unknown;
        x?: unknown;
        y?: unknown;
        facing?: unknown;
      };
      const buildingId = typeof body.buildingId === 'string' ? body.buildingId : '';
      if (!buildingId) {
        json(response, 400, { error: 'buildingId is required' });
        return;
      }
      if (body.op === 'move') {
        if (typeof body.x !== 'number' || typeof body.y !== 'number') {
          json(response, 400, { error: 'move needs numeric x and y (grid cells)' });
          return;
        }
        json(response, 200, { scene: editScene(root, sceneEditMatch[1], { op: 'move', buildingId, x: body.x, y: body.y }) });
        return;
      }
      if (body.op === 'face') {
        if (typeof body.facing !== 'number') {
          json(response, 400, { error: 'face needs a numeric facing (0-3)' });
          return;
        }
        json(response, 200, { scene: editScene(root, sceneEditMatch[1], { op: 'face', buildingId, facing: body.facing }) });
        return;
      }
      json(response, 400, { error: "op must be 'move' or 'face'" });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const sceneReviewMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/review$/);
  if (method === 'POST' && sceneReviewMatch) {
    try {
      const body = (await readJson(request)) as { verdict?: unknown; score?: unknown; notes?: unknown };
      const verdict = body.verdict === 'good' || body.verdict === 'bad' || body.verdict === 'acceptable'
        ? body.verdict
        : null;
      if (!verdict) {
        json(response, 400, { error: 'verdict must be good, acceptable, or bad' });
        return;
      }
      const scene = reviewScene(root, sceneReviewMatch[1], {
        verdict,
        score: typeof body.score === 'number' ? body.score : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
      });
      json(response, 200, { scene });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const sceneMatch = pathname.match(/^\/api\/scenes\/([^/]+)$/);
  if (method === 'GET' && sceneMatch) {
    const scene = loadScene(root, sceneMatch[1]);
    if (!scene) {
      json(response, 404, { error: 'scene not found' });
      return;
    }
    // 导出的 tiles.png/props.png 是快照：素材补进来之后没重新导出，游戏里还是旧图；
    // integrated 则是另一个问题：文件导出了，但游戏代码里根本没引用它
    json(response, 200, {
      scene,
      artStale: artworkStale(root, scene),
      integrated: sceneIntegration(root, scene.id).integrated,
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/scenes') {
    try {
      const body = (await readJson(request)) as {
        spec?: unknown;
        prompt?: unknown;
        kitId?: unknown;
        preset?: unknown;
        seed?: unknown;
        attempts?: unknown;
        requestId?: unknown;
      };
      const requestId = typeof body.requestId === 'string' ? body.requestId : '';
      // 没选套件（或选了 auto）时按描述挑：不这么做的后果是在 Studio 里写"演武场"，
      // 出来的却是欧式村落——套件决定提示词里的 prefab 列表，模型没有别的选择。
      const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
      const requestedKit = typeof body.kitId === 'string' ? body.kitId : undefined;
      const kitId = requestedKit && requestedKit !== 'auto' ? requestedKit : autoKitId(prompt);
      // 只认已知骨架；用错组的值留给 buildScene 按 kind 判定后忽略
      const PRESETS = ['center', 'twin', 'ring', 'grid', 'highstreet'] as const;
      const preset = PRESETS.includes(body.preset as typeof PRESETS[number])
        ? body.preset as typeof PRESETS[number]
        : undefined;
      const outcome = await buildScene(root, {
        spec: body.spec,
        prompt,
        kitId,
        preset,
        seed: typeof body.seed === 'number' ? body.seed : undefined,
        attempts: typeof body.attempts === 'number' ? body.attempts : undefined,
        env: studioEnvironment,
        libraryDir: runtime.getSettings().art.library,
      });
      if (requestId) {
        linkScene(root, requestId, {
          id: outcome.scene.id,
          pass: outcome.scene.validation.pass,
          buildings: outcome.scene.layout.buildings.length,
        });
      }
      json(response, 201, { scene: outcome.scene, finished: outcome.finished, failure: outcome.failure });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/requests') {
    const requests = listRequests(root).map((record) => ({
      ...record,
      stats: requestStats(record),
    }));
    json(response, 200, { requests });
    return;
  }

  if (method === 'POST' && pathname === '/api/requests') {
    try {
      const body = (await readJson(request)) as { title?: unknown; prompt?: unknown; engine?: unknown };
      const created = createRequest(root, {
        title: typeof body.title === 'string' ? body.title : undefined,
        prompt: typeof body.prompt === 'string' ? body.prompt : '',
        engine: typeof body.engine === 'string' ? body.engine : undefined,
      });
      json(response, 201, { request: created, stats: requestStats(created) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const requestMatchUpdate = pathname.match(/^\/api\/requests\/([^/]+)$/);
  const requestStatusMatch = pathname.match(/^\/api\/requests\/([^/]+)\/status$/);
  if (method === 'POST' && requestStatusMatch) {
    try {
      const body = (await readJson(request)) as { status?: unknown; notes?: unknown };
      const status = body.status;
      if (typeof status !== 'string' || !REQUEST_STATUSES.includes(status as RequestStatus)) {
        json(response, 400, { error: `status must be one of ${REQUEST_STATUSES.join(', ')}` });
        return;
      }
      const updated = setRequestStatus(root, requestStatusMatch[1], status as RequestStatus);
      if (typeof body.notes === 'string') {
        saveRequest(root, { ...updated, notes: body.notes });
      }
      json(response, 200, { request: loadRequest(root, requestStatusMatch[1]) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && requestMatchUpdate) {
    try {
      const body = (await readJson(request)) as {
        title?: unknown;
        prompt?: unknown;
        acceptance?: unknown;
        constraints?: unknown;
        notes?: unknown;
      };
      const strings = (value: unknown): string[] | undefined =>
        Array.isArray(value) ? value.map(String) : undefined;
      const updated = updateRequest(root, requestMatchUpdate[1], {
        title: typeof body.title === 'string' ? body.title : undefined,
        prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        acceptance: strings(body.acceptance),
        constraints: strings(body.constraints),
        notes: typeof body.notes === 'string' ? body.notes : undefined,
      });
      json(response, 200, { request: updated, stats: requestStats(updated) });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const requestMatch = pathname.match(/^\/api\/requests\/([^/]+)$/);
  if (method === 'GET' && requestMatch) {
    const record = loadRequest(root, requestMatch[1]);
    if (!record) {
      json(response, 404, { error: 'request not found' });
      return;
    }
    // 需求详情把它的场景解析成摘要，前端不用再拉一遍全量场景
    const all = listScenes(root);
    const scenes = record.scenes
      .map((ref) => all.find((scene) => scene.id === ref.sceneId))
      .filter((scene): scene is NonNullable<typeof scene> => Boolean(scene));
    json(response, 200, { request: record, stats: requestStats(record), scenes });
    return;
  }

  if (method === 'GET' && pathname === '/api/activity') {
    // 只读：计划、最近一轮执行痕迹、源码里的验收标记。
    json(response, 200, readActivity(root));
    return;
  }

  if (method === 'GET' && pathname === '/api/session') {
    /**
     * 一轮对话的完整过程：谁说了什么、调了哪些工具、结果是什么、为什么结束。
     * 只给统计（工具 ×N）看不出"24 步全在读同一个文件"这种事。
     *
     * `?request=<id>` 看这条需求的轮次列表；`?round=<id>` 看某一轮。
     * 都不给时给"最近的轮次"，兼容老前端。
     */
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const requestId = url.searchParams.get('request') ?? undefined;
    const roundId = url.searchParams.get('round') ?? undefined;
    const rounds = listRounds(root, requestId);
    const selected = roundId ? rounds.find((round) => round.id === roundId) : rounds[0];
    if (!selected) {
      // 还没有按轮归档过（老工程）：退回项目里那份单文件
      json(response, 200, { ...readSessionTranscript(root), rounds: [] });
      return;
    }
    json(response, 200, { ...readRound(root, selected.id), rounds, roundId: selected.id });
    return;
  }

  if (method === 'POST' && pathname === '/api/library/ingest') {
    // 把画布上的图收进素材库：复制 → 切分 → 打标签 → 合并索引
    let body: { assetIds?: unknown; force?: unknown };
    try {
      body = (await readJson(request)) as { assetIds?: unknown; force?: unknown };
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
      return;
    }
    const assetIds = Array.isArray(body.assetIds)
      ? body.assetIds.filter((id): id is string => typeof id === 'string')
      : [];
    if (assetIds.length === 0) {
      json(response, 400, { error: '没有选中任何素材' });
      return;
    }
    const settings = runtime.getSettings();
    try {
      assertLibraryUsable(settings.art.library);
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
      return;
    }
    // 打标签要视觉模型；没配就别让人等一轮再报错
    const visionModel = process.env.GAMEDREAM_VISION_MODEL ?? settings.model.model;
    if (!settings.model.apiKey) {
      json(response, 400, {
        error: '视觉模型未配置：设置 → 模型里填 API Key（或设 GAMEDREAM_VISION_MODEL）',
      });
      return;
    }
    try {
      const result = await ingestAssets({
        root,
        libraryDir: settings.art.library,
        assetIds,
        force: body.force === true,
        describer: createOpenAIDescriber({
          apiKey: settings.model.apiKey,
          baseUrl: settings.model.baseUrl,
          model: visionModel,
        }),
      });
      json(response, 200, result);
    } catch (error) {
      json(response, 500, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/state') {
    const canvas = loadCanvas(root);
    const online = await runner.health();
    const state: StudioState = {
      project: loadProject(root),
      assets: scanAssets(root, canvas.inBuild),
      canvas,
      comfyui: {
        url: comfyui.url,
        workflow: comfyui.workflow,
        workflowExists: runner.workflowExists(),
        workflows: runner.listWorkflows(),
        defaultWorkflow: runner.defaultWorkflow('image'),
        defaultAudio: runner.defaultWorkflow('audio'),
        online,
      },
    };
    json(response, 200, state);
    return;
  }

  if (method === 'GET' && pathname === '/api/health') {
    json(response, 200, {
      comfyui: (await runner.health()) ? 'online' : 'offline',
      workflowExists: runner.workflowExists(),
      workflows: runner.listWorkflows(),
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/workflows') {
    json(response, 200, {
      workflows: runner.listWorkflows(),
      defaultImage: runner.defaultWorkflow('image'),
      defaultAudio: runner.defaultWorkflow('audio'),
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/project') {
    const canvas = loadCanvas(root);
    const snapshot = loadProjectSnapshot(root, canvas, {
      url: comfyui.url,
      workflow: comfyui.workflow,
      workflowExists: runner.workflowExists(),
      online: await runner.health(),
    });
    json(response, 200, snapshot);
    return;
  }

  if (method === 'GET' && pathname === '/api/project/screenshot') {
    const canvas = loadCanvas(root);
    const snapshot = loadProjectSnapshot(root, canvas, {
      url: comfyui.url,
      workflow: comfyui.workflow,
      workflowExists: runner.workflowExists(),
      online: false,
    });
    const requested = new URL(request.url ?? '/', 'http://local').searchParams.get('file');
    const relativeFile = requested ?? snapshot.build.screenshot?.file;
    const file = relativeFile && isImageRelativePath(relativeFile)
      ? safeProjectFile(root, relativeFile)
      : undefined;
    if (!file) {
      json(response, 404, { error: 'screenshot not found' });
      return;
    }
    serveFile(request, response, file, false);
    return;
  }

  if (method === 'POST' && pathname === '/api/verify') {
    let visual = false;
    try {
      const body = (await readJson(request)) as { visual?: unknown };
      visual = body.visual === true;
    } catch {
      // Optional body.
    }
    try {
      const run = await executeVerify(root, cliEntry, visual, studioEnvironment);
      json(response, 200, { run });
    } catch (error) {
      json(response, 503, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && pathname === '/api/upload') {
    try {
      const body = (await readJson(request, MAX_UPLOAD_BYTES)) as { name?: unknown; data?: unknown };
      const name = typeof body.name === 'string' ? body.name : '';
      const data = typeof body.data === 'string' ? body.data : '';
      if (!name || !data) {
        json(response, 400, { error: 'name and data are required' });
        return;
      }
      const file = uploadFile(root, name, data.replace(/^data:[^;]+;base64,/, ''));
      json(response, 201, { file });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && pathname === '/api/animation/atlas') {
    try {
      const body = (await readJson(request)) as {
        assetIds?: unknown;
        name?: unknown;
        fps?: unknown;
        loop?: unknown;
      };
      const assetIds = Array.isArray(body.assetIds)
        ? body.assetIds.filter((id): id is string => typeof id === 'string').slice(0, 8)
        : [];
      const atlas = createAnimationAtlas(root, {
        assetIds,
        name: typeof body.name === 'string' ? body.name : undefined,
        fps: typeof body.fps === 'number' ? body.fps : undefined,
        loop: typeof body.loop === 'boolean' ? body.loop : undefined,
      });
      json(response, 201, { atlas });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (method === 'POST' && pathname === '/api/generate') {
    let body: {
      prompt?: unknown;
      transparent?: unknown;
      count?: unknown;
      animation?: unknown;
      audio?: unknown;
      sfx?: unknown;
      duration?: unknown;
      lyrics?: unknown;
      workflowId?: unknown;
      /** 以下只对绑定了对应口的 workflow 生效（见 workflow descriptor 的 bindings） */
      negative?: unknown;
      width?: unknown;
      height?: unknown;
      steps?: unknown;
      /** 图生图：以这张素材为输入（会先上传到 ComfyUI） */
      imageAssetId?: unknown;
      /** 素材显示名：画布按内容/操作起好后传进来，比从 prompt 猜准得多 */
      name?: unknown;
    };
    try {
      body = (await readJson(request)) as typeof body;
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
      return;
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      json(response, 400, { error: 'prompt is required' });
      return;
    }
    if (prompt.length > 2000) {
      json(response, 400, { error: 'prompt is limited to 2000 characters' });
      return;
    }
    const count = body.count === undefined ? 1 : Number(body.count);
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      json(response, 400, { error: 'count must be an integer between 1 and 4' });
      return;
    }
    if (body.sfx === true) {
      const duration = body.duration === undefined ? 0.6 : Number(body.duration);
      if (!Number.isFinite(duration) || duration < 0.1 || duration > 3) {
        json(response, 400, { error: 'sfx duration must be between 0.1 and 3 seconds' });
        return;
      }
      try {
        const result = generateSfx(root, { prompt, duration });
        json(response, 201, { job: result.job, jobs: [result.job] });
      } catch (error) {
        json(response, 400, { error: (error as Error).message });
      }
      return;
    }
    const requestedWorkflow = typeof body.workflowId === 'string'
      ? body.workflowId.trim()
      : '';
    if (body.audio === true) {
      const duration = body.duration === undefined ? 30 : Number(body.duration);
      if (!Number.isFinite(duration) || duration < 10 || duration > 60) {
        json(response, 400, { error: 'audio duration must be between 10 and 60 seconds' });
        return;
      }
      const lyrics = typeof body.lyrics === 'string' ? body.lyrics.slice(0, 2000) : '';
      let job;
      try {
        job = requestedWorkflow && requestedWorkflow !== 'builtin-bgm'
          ? runner.startAudio(prompt, duration, lyrics, requestedWorkflow)
          : audioRunner.start(prompt, duration, lyrics);
      } catch (error) {
        json(response, 400, { error: (error as Error).message });
        return;
      }
      json(response, 202, { job, jobs: [job] });
      return;
    }
    const imageAssetId = typeof body.imageAssetId === 'string' ? body.imageAssetId : '';
    // 带输入图时默认走图生图那条图，否则模型会拿着一张参考图去"凭空生成"
    const selectedWorkflow = requestedWorkflow
      || (imageAssetId ? 'builtin-qwen-image-edit' : runner.defaultWorkflow('image'));
    if (!selectedWorkflow) {
      json(response, 503, { error: `ComfyUI workflow not found: ${comfyui.workflow}` });
      return;
    }
    const workflow = runner.listWorkflows().find((item) => item.id === selectedWorkflow);
    if (!workflow?.valid) {
      json(response, 400, {
        error: workflow?.error ?? `ComfyUI workflow not found: ${selectedWorkflow}`,
      });
      return;
    }
    if (workflow.kind !== 'image') {
      json(response, 400, { error: `ComfyUI workflow is not an image workflow: ${selectedWorkflow}` });
      return;
    }
    // 只透传"给且合法"的口子：非数字或越界的直接忽略，用图里的默认值
    const num = (value: unknown, min: number, max: number): number | undefined => {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return undefined;
      return Math.max(min, Math.min(max, Math.trunc(n)));
    };
    const requestedName = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
    const knobs = {
      ...(requestedName ? { name: requestedName } : {}),
      ...(typeof body.negative === 'string' ? { negative: body.negative.slice(0, 2000) } : {}),
      ...(num(body.width, 256, 2048) !== undefined ? { width: num(body.width, 256, 2048) } : {}),
      ...(num(body.height, 256, 2048) !== undefined ? { height: num(body.height, 256, 2048) } : {}),
      ...(num(body.steps, 4, 60) !== undefined ? { steps: num(body.steps, 4, 60) } : {}),
    };
    let sourceImage: string | undefined;
    if (imageAssetId) {
      const asset = scanAssets(root, []).find((item) => item.id === imageAssetId);
      if (!asset) {
        json(response, 404, { error: `asset not found: ${imageAssetId}` });
        return;
      }
      try {
        // LoadImage 只认 ComfyUI 服务器上的文件，先传一次
        sourceImage = await runner.uploadImage(join(root, asset.file));
      } catch (error) {
        json(response, 502, { error: (error as Error).message });
        return;
      }
    }
    const jobs = body.animation === true
      ? runner.startAnimation(prompt, body.transparent === true, count, selectedWorkflow)
      : runner.startBatch(prompt, body.transparent === true, count, selectedWorkflow, {
          ...knobs,
          ...(sourceImage ? { image: sourceImage } : {}),
        });
    json(response, 202, {
      job: jobs[0],
      jobs,
      animationId: jobs[0]?.animationId,
      workflowId: selectedWorkflow,
    });
    return;
  }

  const jobMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)$/);
  if (method === 'GET' && jobMatch) {
    const job = runner.getJob(jobMatch[1]) ?? audioRunner.getJob(jobMatch[1]);
    if (!job) {
      json(response, 404, { error: 'job not found' });
      return;
    }
    json(response, 200, { job });
    return;
  }

  const rawMatch = pathname.match(/^\/api\/assets\/([a-f0-9]+)\/raw$/);
  if ((method === 'GET' || method === 'HEAD') && rawMatch) {
    const asset = findAsset(root, rawMatch[1]);
    const file = asset ? safeProjectFile(root, asset.file) : undefined;
    if (!asset || !file) {
      json(response, 404, { error: 'asset not found' });
      return;
    }
    response.setHeader('content-type', asset.mime);
    response.setHeader('cache-control', 'public, max-age=60');
    if (method === 'HEAD') {
      response.writeHead(200);
      response.end();
      return;
    }
    createReadStream(file).pipe(response);
    return;
  }

  const renameMatch = pathname.match(/^\/api\/assets\/([a-f0-9]+)\/rename$/);
  if (method === 'POST' && renameMatch) {
    try {
      const body = (await readJson(request)) as { name?: unknown };
      const asset = renameAsset(
        root,
        renameMatch[1],
        typeof body.name === 'string' ? body.name : '',
      );
      json(response, 200, { asset });
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
    }
    return;
  }

  const useMatch = pathname.match(/^\/api\/assets\/([a-f0-9]+)\/use$/);
  if (method === 'POST' && useMatch) {
    const asset = findAsset(root, useMatch[1]);
    if (!asset) {
      json(response, 404, { error: 'asset not found' });
      return;
    }
    let value: boolean | undefined;
    try {
      const body = (await readJson(request)) as { value?: unknown };
      if (typeof body.value === 'boolean') value = body.value;
    } catch {
      // A body is optional for this route.
    }
    const canvas = value === undefined ? toggleInBuild(root, asset.id) : setInBuild(root, asset.id, value);
    json(response, 200, { canvas });
    return;
  }

  if ((method === 'PUT' || method === 'POST') && pathname === '/api/canvas') {
    let body: { nodes?: unknown; inBuild?: unknown };
    try {
      body = (await readJson(request)) as typeof body;
    } catch (error) {
      json(response, 400, { error: (error as Error).message });
      return;
    }
    if (!Array.isArray(body.nodes)) {
      json(response, 400, { error: 'nodes must be an array' });
      return;
    }
    const canvas = saveCanvas(root, {
      nodes: Array.isArray(body.nodes) ? (body.nodes as CanvasNode[]) : [],
      inBuild: Array.isArray(body.inBuild) ? (body.inBuild as string[]) : [],
    });
    syncBuildAssets(root);
    json(response, 200, { canvas });
    return;
  }

  if (pathname === '/api/canvas' && method === 'GET') {
    json(response, 200, loadCanvas(root));
    return;
  }

  json(response, 404, { error: `unknown API route: ${method} ${pathname}` });
}
