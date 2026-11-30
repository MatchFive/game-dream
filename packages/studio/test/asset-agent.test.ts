import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeProvider } from '@gamedream/agent';
import { makeTempDir } from '@gamedream/testing';
import { AssetAgentManager } from '../src/asset-agent.js';
import { WorkflowRegistry } from '../src/workflows.js';
import type { ComfyWorkflowRunner } from '../src/comfyui.js';
import type { StudioSettings } from '../src/settings.js';

function settings(): StudioSettings {
  return {
    model: { provider: 'fake', model: 'fake', baseUrl: '', apiKey: '' },
    image: { url: 'http://127.0.0.1:1', workflow: '', workflowsDir: '' },
    engines: { godotBin: '', unityBin: '' },
  };
}

function fakeRunner(): ComfyWorkflowRunner {
  return {
    listWorkflows: () => [{
      id: 'image',
      name: 'Image',
      description: 'Test image workflow',
      kind: 'image',
      source: 'project',
      valid: true,
    }],
    startBatch: () => [{
      id: 'job-1',
      status: 'queued',
      prompt: 'x',
      transparent: false,
      seed: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      progress: 'queued',
      assetId: 'asset-1',
    }],
    getJob: () => ({
      id: 'job-1',
      status: 'done',
      prompt: 'x',
      transparent: false,
      seed: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      progress: 'ready',
      assetId: 'asset-1',
    }),
  } as unknown as ComfyWorkflowRunner;
}

async function waitFinished(manager: AssetAgentManager, id: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = manager.get(id);
    if (run && run.status !== 'running') return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return manager.get(id);
}

describe('asset agent', () => {
  it('lists workflows, generates a batch, and finishes with events', async () => {
    const root = makeTempDir('gamedream asset agent ');
    const manager = new AssetAgentManager({
      root,
      getRunner: fakeRunner,
      getSettings: settings,
      workflowsDir: join(root, '.gamedream', 'studio', 'workflows'),
      generatedDir: join(root, '.gamedream', 'studio', 'generated'),
      providerFactory: () => new FakeProvider({
        responses: [
          JSON.stringify({ tool: 'list_workflows', args: {} }),
          JSON.stringify({
            tool: 'generate_batch',
            args: { items: [{ prompt: 'hero' }, { prompt: 'slime' }] },
          }),
          JSON.stringify({ tool: 'finish', args: { summary: 'two assets' } }),
        ],
      }),
    });
    const started = manager.start('make two assets');
    const run = await waitFinished(manager, started.id);
    expect(run?.status).toBe('finished');
    expect(run?.events.some((event) => event.type === 'tool/end' && event.tool === 'list_workflows')).toBe(true);
    const generateEvents = run?.events.filter(
      (event) => event.type === 'tool/end' && event.tool === 'generate_batch',
    ) ?? [];
    expect(generateEvents).toHaveLength(1);
    expect(generateEvents[0]?.ok).toBe(true);
    expect(run?.events.some((event) => event.type === 'asset/end')).toBe(true);
  });

  it('refuses to author a workflow and points at the fixed one', async () => {
    // 模型造不出几十个节点的图：把 graph 塞进 tool arguments 会被截断或传空。
    // 现在图是固定的，save_workflow 只负责把模型引回正确路径。
    const root = makeTempDir('gamedream asset fixed wf ');
    const workflowsDir = join(root, '.gamedream', 'studio', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    const manager = new AssetAgentManager({
      root,
      getRunner: fakeRunner,
      getSettings: settings,
      workflowsDir,
      generatedDir: join(root, '.gamedream', 'studio', 'generated'),
      providerFactory: () => new FakeProvider({
        responses: [
          JSON.stringify({ tool: 'save_workflow', args: {} }),
          JSON.stringify({ tool: 'finish', args: {} }),
        ],
      }),
    });
    const started = manager.start('add a workflow');
    const run = await waitFinished(manager, started.id);
    const end2 = run?.events.find((event) => event.type === 'tool/end' && event.tool === 'save_workflow');
    expect(end2?.ok).toBe(false);
    expect(String(end2?.output)).toContain('Workflows are fixed');
    expect(String(end2?.output)).toContain('generate_asset');
    // 项目里不该多出任何 workflow 文件
    expect(readdirSync(workflowsDir)).toHaveLength(0);
  });
});

describe('fixed workflow with knobs', () => {
  it('exposes the built-in qwen image workflow', () => {
    const registry = new WorkflowRegistry({ dirs: [] });
    const image = registry.list().find((item) => item.id === 'builtin-qwen-image-t2i');
    expect(image).toBeTruthy();
    expect(image?.kind).toBe('image');
    expect(image?.source).toBe('builtin');
  });

  it('passes only prompt/negative/size/steps down to the runner', async () => {
    // 图是固定的，能动的只有这几个值；多出来的参数不该被悄悄塞进图里
    const calls: unknown[][] = [];
    const root = makeTempDir('gamedream asset knobs ');
    const manager = new AssetAgentManager({
      root,
      getRunner: () => ({
        listWorkflows: () => [],
        startBatch: (...args: unknown[]) => {
          calls.push(args);
          return [{
            id: 'job-9',
            status: 'queued',
            prompt: 'x',
            transparent: false,
            seed: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            progress: 'queued',
            assetId: 'asset-9',
          }];
        },
        getJob: () => ({
          id: 'job-9',
          status: 'done',
          prompt: 'x',
          transparent: false,
          seed: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          progress: 'ready',
          assetId: 'asset-9',
        }),
      }) as unknown as ComfyWorkflowRunner,
      getSettings: settings,
      workflowsDir: join(root, '.gamedream', 'studio', 'workflows'),
      generatedDir: join(root, '.gamedream', 'studio', 'generated'),
      providerFactory: () => new FakeProvider({
        responses: [
          JSON.stringify({
            tool: 'generate_asset',
            args: { prompt: '森林地貌', negative: '现代建筑', width: 512, height: 512, steps: 12 },
          }),
          JSON.stringify({ tool: 'finish', args: {} }),
        ],
      }),
    });
    const started = manager.start('make a tile');
    await waitFinished(manager, started.id);
    expect(calls).toHaveLength(1);
    const [prompt, transparent, count, workflowId, params] = calls[0];
    expect(prompt).toBe('森林地貌');
    expect(transparent).toBe(false);
    expect(count).toBe(1);
    expect(workflowId).toBeUndefined();
    expect(params).toEqual({ negative: '现代建筑', width: 512, height: 512, steps: 12 });
  });
});
