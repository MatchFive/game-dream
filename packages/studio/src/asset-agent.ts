import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentLoop,
  AgentSession,
  FakeProvider,
  createProvider,
  type HarnessTool,
  type HarnessToolResult,
  type ModelProvider,
} from '@gamedream/agent';
import { createAnimationAtlas } from './animation-atlas.js';
import { scanAssets, setInBuild, syncBuildAssets } from './assets.js';
import { ComfyWorkflowRunner } from './comfyui.js';
import { studioEnv, type StudioSettings } from './settings.js';
import type { ComfyJob } from './types.js';
import { parseWorkflowDescriptor, workflowDescriptorFile } from './workflows.js';

export type AssetAgentStatus = 'running' | 'finished' | 'failed' | 'canceled';

export interface AssetAgentEvent {
  seq: number;
  at: string;
  type: string;
  tool?: string;
  ok?: boolean;
  output?: string;
  data?: unknown;
  error?: string;
}

export interface AssetAgentRun {
  id: string;
  prompt: string;
  status: AssetAgentStatus;
  createdAt: string;
  finishedAt?: string;
  events: AssetAgentEvent[];
  result?: Record<string, unknown>;
  error?: string;
}

interface AssetAgentOptions {
  root: string;
  getRunner: () => ComfyWorkflowRunner;
  getSettings: () => StudioSettings;
  workflowsDir: string;
  generatedDir: string;
  maxSteps?: number;
  providerFactory?: () => ModelProvider;
}

interface AssetContext {
  root: string;
  runner: ComfyWorkflowRunner;
  workflowsDir: string;
  generatedDir: string;
}

const SLEEP = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function waitForJob(
  runner: ComfyWorkflowRunner,
  id: string,
  timeoutMs = 180_000,
): Promise<ReturnType<ComfyWorkflowRunner['getJob']>> {
  return (async () => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const job = runner.getJob(id);
      if (job?.status === 'done' || job?.status === 'error') return job;
      await SLEEP(500);
    }
    return runner.getJob(id);
  })();
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'workflow';
}

function assetProvider(settings: StudioSettings): ModelProvider {
  if (settings.model.provider === 'fake') return new FakeProvider();
  if (!settings.model.apiKey) {
    throw new Error('Asset Agent requires a configured model API key.');
  }
  return createProvider({
    kind: settings.model.provider === 'openai' ? 'openai' : 'auto',
    env: studioEnv(settings),
  });
}

function systemPrompt(): string {
  return [
    'You are the GameDream asset agent.',
    'You create game assets in the current project through ComfyUI workflows and Studio tools.',
    'Start with list_workflows and list_assets. Reuse existing assets instead of duplicating them.',
    'Use generate_asset for one asset or generate_batch for several distinct assets.',
    'Use pack_atlas for animation frames and stage_asset when an asset should enter the build.',
    'Workflows are FIXED. A built-in image workflow (builtin-qwen-image-t2i, kind=image) is always available.',
    'Never author or save a workflow graph. Only adjust its parameters: prompt, negative, width, height, steps.',
    'Every tool argument must be passed inside the tool call arguments, never as text in your reply.',
    'Call finish only when the requested assets exist and are indexed.',
    'Tools:',
    '- list_workflows {}',
    '- list_assets {}',
    '- generate_asset {prompt, kind, count, transparent, workflowId, duration, lyrics}',
    '- generate_batch {items:[{prompt, kind, count, transparent, workflowId, duration, lyrics}]}',
    '- pack_atlas {assetIds, name, fps, loop}',
    '- stage_asset {assetIds, value}',
    '- save_workflow {name, description, kind, workflow, bindings, id}',
    '- finish {summary}',
  ].join('\n');
}

/**
 * 生成一个素材能调的参数。
 *
 * 这份 schema 是**给模型看的接口说明**：没有 properties，模型只会回 `{}`
 * （这正是素材 Agent 一直失败的真正原因之一）。图本身固定，能动的就这几个值。
 */
const ASSET_PARAMS = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: '画面描述，中文即可，写清楚主体、场景、画风' },
    negative: { type: 'string', description: '不想出现的内容（负面提示词）' },
    width: { type: 'integer', minimum: 256, maximum: 2048, description: '宽，默认沿用图里的 1024' },
    height: { type: 'integer', minimum: 256, maximum: 2048, description: '高，默认沿用图里的 1024' },
    steps: { type: 'integer', minimum: 4, maximum: 60, description: '采样步数，默认沿用图里的 25' },
    kind: { type: 'string', enum: ['image', 'audio'], description: '素材类型，默认 image' },
    count: { type: 'integer', minimum: 1, maximum: 4, description: '一次出几张，默认 1' },
    transparent: { type: 'boolean', description: '是否要透明背景' },
    workflowId: { type: 'string', description: '用哪个工作流；不填就用内置的文生图' },
  },
  required: ['prompt'],
} as const;

export class AssetAgentManager {
  private readonly runs = new Map<string, AssetAgentRun>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly options: AssetAgentOptions;

  constructor(options: AssetAgentOptions) {
    this.options = options;
    this.load();
  }

  private directory(id: string): string {
    return join(this.options.root, '.gamedream', 'studio', 'asset-agent', id);
  }

  private load(): void {
    const root = join(this.options.root, '.gamedream', 'studio', 'asset-agent');
    if (!existsSync(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(root, entry.name, 'run.json');
      if (!existsSync(file)) continue;
      try {
        const run = JSON.parse(readFileSync(file, 'utf8')) as AssetAgentRun;
        if (run.status === 'running') {
          run.status = 'failed';
          run.error = 'Studio restarted before the asset agent finished.';
          run.finishedAt = new Date().toISOString();
        }
        run.events = this.readEvents(run.id);
        this.runs.set(run.id, run);
      } catch {
        // Ignore malformed history.
      }
    }
  }

  private readEvents(id: string): AssetAgentEvent[] {
    const file = join(this.directory(id), 'events.jsonl');
    if (!existsSync(file)) return [];
    const events: AssetAgentEvent[] = [];
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as AssetAgentEvent);
      } catch {
        // A partial final line is expected while the agent is writing.
      }
    }
    return events;
  }

  private persist(run: AssetAgentRun): void {
    mkdirSync(this.directory(run.id), { recursive: true });
    writeFileSync(
      join(this.directory(run.id), 'run.json'),
      `${JSON.stringify({ ...run, events: undefined }, null, 2)}\n`,
      'utf8',
    );
  }

  private emit(run: AssetAgentRun, event: Omit<AssetAgentEvent, 'seq' | 'at'>): void {
    const entry: AssetAgentEvent = {
      seq: run.events.length + 1,
      at: new Date().toISOString(),
      ...event,
    };
    run.events.push(entry);
    mkdirSync(this.directory(run.id), { recursive: true });
    appendFileSync(
      join(this.directory(run.id), 'events.jsonl'),
      `${JSON.stringify(entry)}\n`,
      'utf8',
    );
  }

  list(): AssetAgentRun[] {
    return [...this.runs.values()].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    );
  }

  get(id: string): AssetAgentRun | undefined {
    return this.runs.get(id);
  }

  cancel(id: string): AssetAgentRun {
    const run = this.runs.get(id);
    if (!run) throw new Error('asset agent run not found');
    if (run.status === 'running') {
      this.controllers.get(id)?.abort();
      run.status = 'canceled';
      run.finishedAt = new Date().toISOString();
      this.emit(run, { type: 'asset/end', ok: false, error: 'canceled' });
      this.persist(run);
    }
    return run;
  }

  start(prompt: string): AssetAgentRun {
    const value = prompt.trim();
    if (!value) throw new Error('prompt is required');
    if (value.length > 6000) throw new Error('prompt is limited to 6000 characters');
    if (!this.options.providerFactory) assetProvider(this.options.getSettings());
    const run: AssetAgentRun = {
      id: `asset-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      prompt: value,
      status: 'running',
      createdAt: new Date().toISOString(),
      events: [],
    };
    this.runs.set(run.id, run);
    this.persist(run);
    this.emit(run, { type: 'asset/start', output: value });
    void this.run(run);
    return run;
  }

  private provider(): ModelProvider {
    if (this.options.providerFactory) return this.options.providerFactory();
    return assetProvider(this.options.getSettings());
  }

  private tools(): HarnessTool<AssetContext>[] {
    const raw: Array<{
      name: string;
      description: string;
      /** 给模型的 JSON Schema。没有它模型根本不知道该传什么——实测会直接传 {} */
      parameters?: Record<string, unknown>;
      execute: (args: Record<string, unknown>, context: AssetContext) => Promise<HarnessToolResult>;
    }> = [
      {
        name: 'list_workflows',
        description: 'List available ComfyUI workflows with kind and description.',
        async execute(_args, context) {
          return {
            ok: true,
            output: JSON.stringify(context.runner.listWorkflows(), null, 2),
          };
        },
      },
      {
        name: 'list_assets',
        description: 'List project assets by id, name, kind, file, and build selection.',
        async execute(_args, context) {
          const assets = scanAssets(context.root).map((asset) => ({
            id: asset.id,
            name: asset.name,
            kind: asset.kind,
            file: asset.file,
            inBuild: asset.inBuild,
          }));
          return { ok: true, output: JSON.stringify(assets, null, 2) };
        },
      },
      {
        name: 'generate_asset',
        description:
          'Generate one image or audio asset. The workflow graph is fixed; '
          + 'you only choose prompt/negative/width/height/steps.',
        parameters: ASSET_PARAMS,
        execute: async (args, context) => this.generateOne(args, context),
      },
      {
        name: 'generate_batch',
        description: 'Generate several distinct assets in one call. Each item takes the same fields as generate_asset.',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 12,
              items: ASSET_PARAMS,
            },
          },
          required: ['items'],
        },
        execute: async (args, context) => {
          const items = Array.isArray(args.items) ? args.items.slice(0, 12) : [];
          if (items.length === 0) return { ok: false, output: 'items must be a non-empty array' };
          const results: unknown[] = [];
          let ok = true;
          for (const item of items) {
            const value = typeof item === 'string'
              ? { prompt: item }
              : typeof item === 'object' && item !== null
                ? (item as Record<string, unknown>)
                : { prompt: '' };
            const result = await this.generateOne(value, context);
            ok = ok && result.ok;
            results.push(result.data ?? result.output);
          }
          return { ok, output: JSON.stringify(results, null, 2), data: results };
        },
      },
      {
        name: 'pack_atlas',
        description: 'Pack image asset frames into a transparent animation atlas.',
        async execute(args, context) {
          const assetIds = Array.isArray(args.assetIds)
            ? args.assetIds.filter((id): id is string => typeof id === 'string')
            : [];
          const atlas = createAnimationAtlas(context.root, {
            assetIds,
            name: typeof args.name === 'string' ? args.name : undefined,
            fps: typeof args.fps === 'number' ? args.fps : undefined,
            loop: typeof args.loop === 'boolean' ? args.loop : undefined,
          });
          return { ok: true, output: JSON.stringify(atlas, null, 2), data: atlas };
        },
      },
      {
        name: 'stage_asset',
        description: 'Add or remove assets from the build selection and sync build assets.',
        async execute(args, context) {
          const assetIds = Array.isArray(args.assetIds)
            ? args.assetIds.filter((id): id is string => typeof id === 'string')
            : typeof args.assetId === 'string'
              ? [args.assetId]
              : [];
          if (assetIds.length === 0) return { ok: false, output: 'assetIds are required' };
          const value = args.value !== false;
          let canvas: ReturnType<typeof setInBuild> | undefined;
          for (const id of assetIds) canvas = setInBuild(context.root, id, value);
          syncBuildAssets(context.root);
          return { ok: true, output: JSON.stringify(canvas, null, 2), data: canvas };
        },
      },
      {
        name: 'save_workflow',
        description:
          'Disabled. Workflows are fixed by the project; do not author a workflow graph. '
          + 'Call generate_asset with prompt/negative/width/height/steps instead.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          return {
            ok: false,
            output:
              'Workflows are fixed — do not create one. The graph is already available '
              + '(builtin-qwen-image-t2i, kind=image). Call generate_asset with '
              + '{prompt, negative, width, height, steps} and only change those values.',
          };
        },
      },
      {
        name: 'finish',
        description: 'Finish after the requested assets are generated and indexed.',
        async execute(args) {
          return { ok: true, output: String(args.summary ?? 'finished') };
        },
      },
    ];
    return raw.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters ?? {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      execute: async (args, context) => tool.execute(args, context),
    }));
  }

  private async generateOne(
    args: Record<string, unknown>,
    context: AssetContext,
  ): Promise<HarnessToolResult> {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return { ok: false, output: 'prompt is required' };
    const kind = args.kind === 'audio' ? 'audio' : 'image';
    const workflowId = typeof args.workflowId === 'string' ? args.workflowId : undefined;
    if (kind === 'audio') {
      const duration = typeof args.duration === 'number' ? args.duration : 30;
      const lyrics = typeof args.lyrics === 'string' ? args.lyrics : '';
      let job: ComfyJob;
      try {
        job = context.runner.startAudio(prompt, duration, lyrics, workflowId);
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
      const done = await waitForJob(context.runner, job.id);
      const ok = done?.status === 'done';
      return {
        ok,
        output: JSON.stringify(done ?? null, null, 2),
        data: { jobs: [done], assetIds: done?.assetId ? [done.assetId] : [] },
      };
    }
    const count = typeof args.count === 'number' ? Math.max(1, Math.min(4, Math.trunc(args.count))) : 1;
    // 只有 bindings 里声明过的口子会被写进图；没声明的图会忽略这些值
    const params = {
      ...(typeof args.negative === 'string' ? { negative: args.negative } : {}),
      ...(typeof args.width === 'number' ? { width: Math.max(256, Math.min(2048, Math.trunc(args.width))) } : {}),
      ...(typeof args.height === 'number' ? { height: Math.max(256, Math.min(2048, Math.trunc(args.height))) } : {}),
      ...(typeof args.steps === 'number' ? { steps: Math.max(4, Math.min(60, Math.trunc(args.steps))) } : {}),
      ...(typeof args.seed === 'number' ? { seed: Math.trunc(args.seed) } : {}),
    };
    let jobs;
    try {
      jobs = context.runner.startBatch(prompt, args.transparent === true, count, workflowId, params);
    } catch (error) {
      return { ok: false, output: (error as Error).message };
    }
    const done = await Promise.all(jobs.map((job) => waitForJob(context.runner, job.id)));
    const complete = done.filter((job) => job?.status === 'done');
    return {
      ok: complete.length === done.length,
      output: JSON.stringify(done, null, 2),
      data: {
        jobs: done,
        assetIds: complete.map((job) => job?.assetId).filter(Boolean),
      },
    };
  }

  private async run(run: AssetAgentRun): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    try {
      const runner = this.options.getRunner();
      const settings = this.options.getSettings();
      const provider = this.provider();
      const context: AssetContext = {
        root: this.options.root,
        runner,
        workflowsDir: this.options.workflowsDir,
        generatedDir: this.options.generatedDir,
      };
      const session = new AgentSession(
        systemPrompt(),
        `Create assets for this request:\n${run.prompt}\n\nProject: ${this.options.root}`,
      );
      const loop = new AgentLoop<AssetContext>({
        system: systemPrompt(),
        initialUser: `Create assets for this request:\n${run.prompt}\n\nProject: ${this.options.root}`,
        provider,
        tools: this.tools().map((tool) => ({
          ...tool,
          execute: async (args, toolContext) => {
            this.emit(run, { type: 'tool/start', tool: tool.name });
            try {
              const result = await tool.execute(args, toolContext);
              this.emit(run, {
                type: 'tool/end',
                tool: tool.name,
                ok: result.ok,
                output: result.output.slice(0, 8000),
                data: result.data,
              });
              return result;
            } catch (error) {
              this.emit(run, {
                type: 'tool/end',
                tool: tool.name,
                ok: false,
                error: (error as Error).message,
              });
              throw error;
            }
          },
        })),
        context,
        maxSteps: this.options.maxSteps ?? 16,
        session,
        signal: controller.signal,
        nativeTools: Boolean(provider.completeChatWithUsage),
        canFinish: () => ({ ok: true }),
        onChunk: (chunk) => this.emit(run, { type: 'assistant/chunk', output: chunk }),
      });
      const result = await loop.run();
      run.status = result.finished ? 'finished' : 'failed';
      run.finishedAt = new Date().toISOString();
      run.result = {
        finished: result.finished,
        steps: result.steps,
        actions: result.actions,
        usage: result.usage,
        provider: settings.model.provider,
      };
      this.emit(run, { type: 'asset/end', ok: result.finished, data: run.result });
    } catch (error) {
      run.status = controller.signal.aborted ? 'canceled' : 'failed';
      run.error = (error as Error).message;
      run.finishedAt = new Date().toISOString();
      this.emit(run, { type: 'asset/end', ok: false, error: run.error });
    } finally {
      this.controllers.delete(run.id);
      this.persist(run);
    }
  }
}
