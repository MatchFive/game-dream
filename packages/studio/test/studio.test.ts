import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { createAnimationAtlas } from '../src/animation-atlas.js';
import { loadCanvas, renameAsset, saveCanvas, scanAssets, setInBuild, syncBuildAssets, toggleInBuild } from '../src/assets.js';
import { ComfyAudioRunner, ComfyRunner } from '../src/comfyui.js';
import { loadProjectSnapshot, loadRuns } from '../src/project.js';
import { startStudioServer } from '../src/server.js';

let root: string;

function seedProject(): void {
  mkdirSync(join(root, 'modules', 'system.survivor', 'assets'), { recursive: true });
  mkdirSync(join(root, 'docs', 'evidence'), { recursive: true });
  mkdirSync(join(root, '.gamedream', 'studio', 'generated'), { recursive: true });
  writeFileSync(
    join(root, 'modules', 'system.survivor', 'assets', 'player.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  writeFileSync(join(root, 'modules', 'system.survivor', 'assets', 'bgm.mp3'), 'audio');
  writeFileSync(join(root, 'docs', 'evidence', 'real-v2-screenshot.png'), 'png');
  writeFileSync(join(root, '.gamedream', 'studio', 'generated', 'concept.png'), 'png');
  writeFileSync(
    join(root, '.gamedream', 'studio', 'generated', 'concept.json'),
    JSON.stringify({ name: 'Forest Warden', prompt: 'a forest warden', seed: 42, file: 'concept.png' }),
  );
}

describe('studio assets', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gamedream-studio-'));
    seedProject();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('scans modules, evidence screenshots, and generated metadata', () => {
    const assets = scanAssets(root);
    expect(assets).toHaveLength(4);
    expect(assets.find((asset) => asset.name === 'Player')?.kind).toBe('sprite');
    expect(assets.find((asset) => asset.name === 'BGM loop')?.kind).toBe('audio');
    expect(assets.find((asset) => asset.name === 'Real V2 Screenshot')?.kind).toBe('screenshot');
    const generated = assets.find((asset) => asset.source === 'generated');
    expect(generated).toMatchObject({ name: 'Forest Warden', prompt: 'a forest warden', seed: '42' });
  });

  it('persists canvas nodes and build selection', () => {
    const asset = scanAssets(root).find((entry) => entry.kind === 'concept')!;
    saveCanvas(root, {
      nodes: [
        { id: 'hero', kind: 'asset', assetId: asset.id, x: 10, y: 20, width: 300 },
        {
          id: 'walk',
          kind: 'animation',
          assetIds: [asset.id, asset.id],
          x: 320,
          y: 20,
          width: 300,
        },
      ],
      inBuild: [],
    });
    expect(loadCanvas(root).nodes[0]).toMatchObject({ id: 'hero', assetId: asset.id });
    expect(loadCanvas(root).nodes[1]).toMatchObject({ id: 'walk', kind: 'animation' });
    expect(setInBuild(root, asset.id, true).inBuild).toEqual([asset.id]);
    expect(toggleInBuild(root, asset.id).inBuild).toEqual([]);
  });

  it('renames an asset display name without changing its id or file', () => {
    const asset = scanAssets(root).find((entry) => entry.kind === 'concept')!;
    const renamed = renameAsset(root, asset.id, '  Forest Hero  ');
    expect(renamed).toMatchObject({ id: asset.id, file: asset.file, name: 'Forest Hero' });
    const reloaded = scanAssets(root).find((entry) => entry.id === asset.id);
    expect(reloaded?.name).toBe('Forest Hero');
    expect(readFileSync(join(root, '.gamedream', 'studio', 'asset-names.json'), 'utf8'))
      .toContain('Forest Hero');
  });

  it('packs equal-sized animation frames into a transparent PNG atlas', () => {
    const frame = (red: number, green: number, blue: number) => {
      const png = new PNG({ width: 2, height: 2 });
      for (let index = 0; index < 4; index += 1) {
        png.data[index * 4] = red;
        png.data[index * 4 + 1] = green;
        png.data[index * 4 + 2] = blue;
        png.data[index * 4 + 3] = index === 3 ? 0 : 255;
      }
      return PNG.sync.write(png);
    };
    mkdirSync(join(root, 'assets'), { recursive: true });
    writeFileSync(join(root, 'assets', 'atlas-a.png'), frame(255, 0, 0));
    writeFileSync(join(root, 'assets', 'atlas-b.png'), frame(0, 255, 0));
    const frames = scanAssets(root)
      .filter((asset) => asset.file.includes('atlas-'))
      .map((asset) => asset.id);
    const result = createAnimationAtlas(root, {
      assetIds: frames,
      name: 'Walk atlas',
      fps: 10,
      loop: true,
    });
    const sheet = PNG.sync.read(readFileSync(join(root, result.file)));
    expect(sheet.width).toBe(4);
    expect(sheet.height).toBe(2);
    expect(result).toMatchObject({
      frameWidth: 2,
      frameHeight: 2,
      frameCount: 2,
      fps: 10,
      loop: true,
    });
    const metadata = JSON.parse(readFileSync(join(root, result.manifest), 'utf8'));
    expect(metadata).toMatchObject({ kind: 'animation-atlas', frameCount: 2, fps: 10 });
    expect(existsSync(join(root, result.buildFile))).toBe(true);
    const web = JSON.parse(readFileSync(join(root, result.webManifest), 'utf8'));
    expect(web.image).toContain('game/build-assets/animations/Walk-atlas-');
    expect(web).toMatchObject({
      frameWidth: 2,
      frameHeight: 2,
      frameCount: 2,
      fps: 10,
    });
    const godot = readFileSync(join(root, result.godotResource), 'utf8');
    expect(godot).toContain('[gd_resource type="SpriteFrames"');
    expect(godot).toContain('region = Rect2(2, 0, 2, 2)');
    const index = JSON.parse(readFileSync(join(root, result.index), 'utf8'));
    expect(index.animations[0]).toMatchObject({
      name: 'Walk atlas',
      frameWidth: 2,
      frameHeight: 2,
      frameCount: 2,
      fps: 10,
      loop: true,
    });
  });

  it('stages selected assets into the project build and removes them on unselect', () => {
    mkdirSync(join(root, 'ProjectSettings'), { recursive: true });
    writeFileSync(join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.9f1\n');
    const asset = scanAssets(root).find((entry) => entry.kind === 'concept')!;
    setInBuild(root, asset.id, true);
    const manifestFile = join(root, 'game', 'build-assets', 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
      assets: Array<{ id: string; file: string }>;
    };
    expect(manifest.assets).toHaveLength(1);
    expect(manifest.assets[0]?.id).toBe(asset.id);
    expect(manifest.assets[0]?.file).toMatch(/^game\/build-assets\/studio\//);
    expect(existsSync(join(root, manifest.assets[0]!.file))).toBe(true);
    expect(existsSync(join(
      root,
      'Assets',
      'StreamingAssets',
      manifest.assets[0]!.file,
    ))).toBe(true);

    setInBuild(root, asset.id, false);
    const cleared = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
      assets: Array<{ file: string }>;
    };
    expect(cleared.assets).toEqual([]);
    expect(existsSync(join(root, manifest.assets[0]!.file))).toBe(false);
  });

  it('writes role bindings for selected BGM and player sprites', () => {
    mkdirSync(join(root, 'assets'), { recursive: true });
    writeFileSync(join(root, 'assets', 'player.png'), 'png');
    const assets = scanAssets(root);
    const bgm = assets.find((asset) => asset.name === 'BGM loop')!;
    const player = assets.find((asset) => asset.name === 'Player')!;
    setInBuild(root, bgm.id, true);
    setInBuild(root, player.id, true);
    const bindings = JSON.parse(
      readFileSync(join(root, 'game', 'build-assets', 'bindings.json'), 'utf8'),
    ) as {
      bgm?: { file: string };
      player?: { file: string };
      sfx: unknown[];
    };
    expect(bindings.bgm?.file).toMatch(/bgm-.*\.mp3$/);
    expect(bindings.player?.file).toMatch(/player-.*\.png$/);
    expect(bindings.sfx).toEqual([]);
  });

  it('records a visual playtest review through the Web CLI', async () => {
    writeFileSync(join(root, 'index.html'), '<!doctype html>');
    const fakeCli = join(root, 'fake-web-visual.mjs');
    writeFileSync(
      fakeCli,
      [
        'const args = process.argv.slice(2);',
        "if (args[0] === 'web' && args[1] === 'verify') {",
        "  console.log(JSON.stringify({ passed: true, visual: { passed: true, imagePath: 'game/screenshots/screenshot.png' } }));",
        '} else {',
        "  console.log(JSON.stringify({ gates: { G1: { status: 'pass' }, G2: { status: 'pass' }, G3: { status: 'pass' } } }));",
        '}',
      ].join('\n'),
    );
    const studio = await startStudioServer({
      projectDir: root,
      port: 0,
      cliEntry: fakeCli,
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(root, 'missing.json') },
    });
    try {
      const response = await fetch(`${studio.url}/api/playtest/visual`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as {
        run: { ok: boolean; gates: Record<string, { status: string }> };
      };
      expect(body.run.ok).toBe(true);
      expect(body.run.gates.G1.status).toBe('pass');
      expect(body.run.gates.G6.status).toBe('pass');
      expect(loadRuns(root)[0]?.gates.G6.status).toBe('pass');
    } finally {
      await studio.close();
    }
  });

  it('builds a project snapshot with screenshot and durable runs', () => {
    const canvas = saveCanvas(root, { nodes: [], inBuild: [] });
    const snapshot = loadProjectSnapshot(root, canvas, {
      url: 'http://127.0.0.1:1',
      workflow: 'missing.json',
      workflowExists: false,
      online: false,
    });
    expect(snapshot.build.screenshot?.file).toContain('real-v2-screenshot.png');
    expect(snapshot.build.engine).toBe('unknown');
    expect(snapshot.build.runs).toEqual([]);
  });

  it('starts a bounded batch with one seed per variant', () => {
    const runner = new ComfyRunner(
      { url: 'http://127.0.0.1:1', workflow: join(root, 'missing.json') },
      join(root, '.gamedream', 'studio', 'generated'),
      root,
    );
    const jobs = runner.startBatch('a test batch', false, 4);
    expect(jobs).toHaveLength(4);
    expect(jobs.map((job) => job.variant)).toEqual([1, 2, 3, 4]);
    expect(jobs.every((job) => job.batchSize === 4)).toBe(true);
    expect(new Set(jobs.map((job) => job.seed)).size).toBeGreaterThan(1);
    const animation = runner.startAnimation('walk cycle', true, 9);
    expect(animation).toHaveLength(4);
    expect(new Set(animation.map((job) => job.animationId)).size).toBe(1);
    expect(animation.map((job) => job.frameIndex)).toEqual([1, 2, 3, 4]);
    expect(animation.every((job) => job.frameCount === 4)).toBe(true);
    expect(runner.startBatch('clamped', false, 99)).toHaveLength(4);
    expect(runner.startBatch('minimum', false, 0)).toHaveLength(1);
  });

  it('serves state, project, uploads, verification, files, and canvas saves', async () => {
    const fakeCli = join(root, 'fake-verify.mjs');
    writeFileSync(
      fakeCli,
      'console.log(JSON.stringify({ gates: { G1: { status: "pass" }, G2: { status: "pass" }, G3: { status: "pass" } }, engine: "present" }));\n',
    );
    const studio = await startStudioServer({
      projectDir: root,
      port: 0,
      cliEntry: fakeCli,
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(root, 'missing.json') },
    });
    try {
      const state = await fetch(`${studio.url}/api/state`).then((response) => response.json()) as {
        assets: Array<{ id: string; name: string }>;
        canvas: { nodes: unknown[] };
        comfyui: { workflowExists: boolean };
      };
      expect(state.assets.length).toBe(4);
      expect(state.canvas.nodes).toEqual([]);
      // 内置的 Qwen 文生图图始终可用，所以这个标志不再取决于用户有没有配 workflow 文件
      expect(state.comfyui.workflowExists).toBe(true);

      const assetAgentRuns = await fetch(`${studio.url}/api/asset-agent`)
        .then((response) => response.json()) as { runs: unknown[] };
      expect(assetAgentRuns.runs).toEqual([]);
      expect((await fetch(`${studio.url}/api/asset-agent/missing`)).status).toBe(404);

      const project = await fetch(`${studio.url}/api/project`).then((response) => response.json()) as {
        build: { screenshot?: { file: string }; runs: unknown[] };
      };
      expect(project.build.screenshot?.file).toContain('real-v2-screenshot.png');
      expect(project.build.runs).toEqual([]);

      const screenshot = await fetch(`${studio.url}/api/project/screenshot`);
      expect(screenshot.status).toBe(200);

      const asset = state.assets.find((entry) => entry.name === 'Forest Warden')!;
      const raw = await fetch(`${studio.url}/api/assets/${asset.id}/raw`);
      expect(raw.status).toBe(200);

      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
      const uploaded = await fetch(`${studio.url}/api/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'imported.svg', data: svg }),
      }).then((response) => response.json()) as { file: string };
      expect(uploaded.file).toContain('assets/uploads/');
      expect(existsSync(join(root, uploaded.file))).toBe(true);

      const verify = await fetch(`${studio.url}/api/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).then((response) => response.json()) as {
        run: { ok: boolean; gates: Record<string, { status: string }> };
      };
      expect(verify.run.ok).toBe(true);
      expect(verify.run.gates.G1.status).toBe('pass');
      expect(loadRuns(root)).toHaveLength(1);

      const save = await fetch(`${studio.url}/api/canvas`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nodes: [{ id: 'hero', kind: 'asset', assetId: asset.id, x: 10, y: 20, width: 300 }],
          inBuild: [asset.id],
        }),
      }).then((response) => response.json()) as { canvas: { inBuild: string[] } };
      expect(save.canvas.inBuild).toEqual([asset.id]);
      const staged = JSON.parse(
        readFileSync(join(root, 'game', 'build-assets', 'manifest.json'), 'utf8'),
      ) as { assets: Array<{ id: string; file: string }> };
      expect(staged.assets[0]?.id).toBe(asset.id);
      expect(existsSync(join(root, staged.assets[0]!.file))).toBe(true);

      const generation = await fetch(`${studio.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'a test asset' }),
      });
      // 以前没有 workflow 配置就 503；现在内置图始终可用，请求会被接受（202，后台跑）
      expect(generation.status).toBe(202);

      const rejectedCount = await fetch(`${studio.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'a test asset', count: 5 }),
      });
      expect(rejectedCount.status).toBe(400);

      const initialWorkflows = await fetch(`${studio.url}/api/workflows`)
        .then((response) => response.json()) as {
          workflows: Array<{ id: string; kind: string }>;
          defaultAudio: string;
        };
      expect(initialWorkflows.workflows.some((entry) => entry.id === 'builtin-bgm')).toBe(true);
      expect(initialWorkflows.defaultAudio).toBe('builtin-bgm');

      const workflowDir = join(root, '.gamedream', 'studio', 'workflows');
      mkdirSync(workflowDir, { recursive: true });
      writeFileSync(
        join(workflowDir, 'custom.json'),
        JSON.stringify({
          name: 'Custom Image',
          description: 'A custom test workflow',
          kind: 'image',
          workflow: {
            '1': { class_type: 'TextEncode', inputs: { prompt: '' } },
            '2': { class_type: 'SaveImage', inputs: { seed: 0, images: [] } },
          },
          bindings: {
            prompt: { node: '1', input: 'prompt' },
            seed: { node: '2', input: 'seed' },
            output: { node: '2', output: 'images' },
          },
        }),
        'utf8',
      );
      const listed = await fetch(`${studio.url}/api/workflows`)
        .then((response) => response.json()) as {
          workflows: Array<{ id: string; name: string; kind: string }>;
        };
      expect(listed.workflows.find((entry) => entry.id === 'custom')).toMatchObject({
        name: 'Custom Image',
        kind: 'image',
      });

      const customGeneration = await fetch(`${studio.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'custom test', workflowId: 'custom', count: 2 }),
      });
      expect(customGeneration.status).toBe(202);
      const customBody = await customGeneration.json() as {
        workflowId: string;
        jobs: Array<{ workflowId: string; kind: string }>;
      };
      expect(customBody.workflowId).toBe('custom');
      expect(customBody.jobs).toHaveLength(2);
      expect(customBody.jobs.every((job) => job.workflowId === 'custom')).toBe(true);
    } finally {
      await studio.close();
    }
  });

  it('generates a procedural SFX WAV without ComfyUI', async () => {
    const studio = await startStudioServer({
      projectDir: root,
      port: 0,
      cliEntry: join(root, 'missing-cli.mjs'),
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(root, 'missing.json') },
    });
    try {
      const response = await fetch(`${studio.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'coin pickup', sfx: true, duration: 0.3 }),
      });
      expect(response.status).toBe(201);
      const body = await response.json() as {
        job: { id: string; status: string; duration: number; assetId?: string };
      };
      expect(body.job.status).toBe('done');
      expect(body.job.duration).toBe(0.3);
      expect(body.job.assetId).toBeTruthy();
      const asset = scanAssets(root).find((entry) => entry.id === body.job.assetId);
      expect(asset).toMatchObject({ kind: 'audio', mime: 'audio/wav', name: 'SFX pickup' });
      expect(asset?.file.endsWith('.wav')).toBe(true);

      const raw = await fetch(`${studio.url}/api/assets/${body.job.assetId}/raw`);
      expect(raw.headers.get('content-type')).toBe('audio/wav');
      const bytes = Buffer.from(await raw.arrayBuffer());
      expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(bytes.length).toBeGreaterThan(44);

      const rejected = await fetch(`${studio.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'coin pickup', sfx: true, duration: 9 }),
      });
      expect(rejected.status).toBe(400);
    } finally {
      await studio.close();
    }
  });

  it('generates and indexes a BGM track through ComfyUI audio outputs', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/prompt') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ prompt_id: 'prompt-audio' }));
        return;
      }
      if (request.url === '/history/prompt-audio') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          'prompt-audio': {
            outputs: {
              '9': { audio: [{ filename: 'bgm.mp3', subfolder: '', type: 'output' }] },
            },
          },
        }));
        return;
      }
      if (request.url?.startsWith('/view?')) {
        response.writeHead(200, { 'content-type': 'audio/mpeg' });
        response.end(Buffer.from('ID3 fixture'));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const runner = new ComfyAudioRunner(
        `http://127.0.0.1:${port}`,
        join(root, '.gamedream', 'studio', 'generated'),
        root,
        5,
      );
      const job = runner.start('calm forest loop', 30);
      let result = runner.getJob(job.id);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        result = runner.getJob(job.id);
        if (result?.status === 'done' || result?.status === 'error') break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      }
      expect(result?.status).toBe('done');
      const file = join(root, '.gamedream', 'studio', 'generated', `${job.id}.mp3`);
      expect(existsSync(file)).toBe(true);
      expect(result?.assetId).toBe(
        scanAssets(root).find((asset) => asset.file.endsWith(`${job.id}.mp3`))?.id,
      );
      const metadata = JSON.parse(
        readFileSync(join(root, '.gamedream', 'studio', 'generated', `${job.id}.json`), 'utf8'),
      );
      expect(metadata).toMatchObject({ kind: 'audio', duration: 30, prompt: 'calm forest loop' });
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('reports a built Unity player as playtestable', async () => {
    mkdirSync(join(root, 'ProjectSettings'), { recursive: true });
    writeFileSync(join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.9f1\n');
    mkdirSync(join(root, 'Builds', 'Windows'), { recursive: true });
    writeFileSync(join(root, 'Builds', 'Windows', 'GameDream.exe'), 'not launched by this test');
    const studio = await startStudioServer({
      projectDir: root,
      port: 0,
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(root, 'missing.json') },
    });
    try {
      const capabilities = await fetch(`${studio.url}/api/playtest/capabilities`)
        .then((response) => response.json()) as {
          engine: string;
          unity: { available: boolean; player?: string };
        };
      expect(capabilities.engine).toBe('unity');
      expect(capabilities.unity).toEqual({
        available: true,
        player: 'Builds/Windows/GameDream.exe',
      });
    } finally {
      await studio.close();
    }
  });

  it('embeds a Godot Web export when build/web exists', async () => {
    const project = mkdtempSync(join(tmpdir(), 'gamedream-studio-godot-web-'));
    writeFileSync(join(project, 'project.godot'), '[application]\n');
    mkdirSync(join(project, 'build', 'web'), { recursive: true });
    writeFileSync(join(project, 'build', 'web', 'index.html'), '<!doctype html><head></head><script src="/game.js"></script>');
    writeFileSync(join(project, 'build', 'web', 'game.js'), 'console.log("godot-web");');
    const studio = await startStudioServer({
      projectDir: project,
      port: 0,
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(project, 'missing.json') },
    });
    try {
      const capabilities = await fetch(`${studio.url}/api/playtest/capabilities`)
        .then((response) => response.json()) as {
          engine: string;
          godot: { web: { available: boolean; url: string } };
        };
      expect(capabilities.engine).toBe('godot');
      expect(capabilities.godot.web).toEqual({ available: true, url: '/play/' });

      const start = await fetch(`${studio.url}/api/playtest/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).then((response) => response.json()) as { mode: string; url: string };
      expect(start).toEqual({ mode: 'iframe', url: '/play/' });

      const page = await fetch(`${studio.url}/play/`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('<base href="/play/">');
      expect(html).toContain('src="/play/game.js"');
      const script = await fetch(`${studio.url}/play/game.js`);
      expect(script.status).toBe(200);
      expect(await script.text()).toContain('godot-web');
    } finally {
      await studio.close();
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('serves a web playtest and reports playable capabilities', async () => {
    const playRoot = mkdtempSync(join(tmpdir(), 'gamedream-studio-play-'));
    writeFileSync(
      join(playRoot, 'index.html'),
      '<!doctype html><head><link rel="stylesheet" href="/style.css"></head><script src="/game.js"></script>',
    );
    writeFileSync(join(playRoot, 'style.css'), 'body { background: url("/bg.png"); }');
    writeFileSync(join(playRoot, 'bg.png'), 'not-a-real-png');
    writeFileSync(join(playRoot, 'game.js'), 'console.log("playable");');
    mkdirSync(join(playRoot, 'sub'), { recursive: true });
    writeFileSync(
      join(playRoot, 'sub', 'index.html'),
      '<!doctype html><head></head><img src="/nested.png">',
    );
    const playStudio = await startStudioServer({
      projectDir: playRoot,
      port: 0,
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(playRoot, 'missing.json') },
    });
    try {
      const capabilities = await fetch(`${playStudio.url}/api/playtest/capabilities`)
        .then((response) => response.json()) as {
          engine: string;
          web: { available: boolean; url: string };
        };
      expect(capabilities.engine).toBe('web');
      expect(capabilities.web).toMatchObject({ available: true, url: '/play/' });

      const start = await fetch(`${playStudio.url}/api/playtest/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).then((response) => response.json()) as { mode: string; url: string };
      expect(start).toEqual({ mode: 'iframe', url: '/play/' });

      const page = await fetch(`${playStudio.url}/play/`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('<base href="/play/">');
      expect(html).toContain('src="/play/game.js"');
      expect(html).toContain('href="/play/style.css"');
      expect(html).toContain('window.fetch=function');
      expect(html).toContain('HTMLImageElement');
      expect(html).toContain('XMLHttpRequest.prototype.open');
      expect(html).toContain('<\\/script>');
      const style = await fetch(`${playStudio.url}/play/style.css`);
      expect(style.status).toBe(200);
      expect(await style.text()).toContain('url("/play/bg.png")');
      const script = await fetch(`${playStudio.url}/play/game.js`);
      expect(script.status).toBe(200);
      expect(await script.text()).toContain('playable');

      const nested = await fetch(`${playStudio.url}/play/sub/`);
      expect(nested.status).toBe(200);
      const nestedHtml = await nested.text();
      expect(nestedHtml).toContain('<base href="/play/sub/">');
      expect(nestedHtml).toContain('src="/play/sub/nested.png"');

      const stop = await fetch(`${playStudio.url}/api/playtest/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(stop.status).toBe(200);
    } finally {
      await playStudio.close();
      rmSync(playRoot, { recursive: true, force: true });
    }
  });

  it('does not delete files outside game/build-assets from a stale manifest', () => {
    writeFileSync(join(root, 'secret.txt'), 'keep', 'utf8');
    mkdirSync(join(root, 'game', 'build-assets'), { recursive: true });
    writeFileSync(
      join(root, 'game', 'build-assets', 'manifest.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        assets: [{
          id: 'stale',
          name: 'Stale',
          file: 'game/build-assets/../../secret.txt',
          source: 'studio',
          kind: 'sprite',
          mime: 'image/png',
        }],
      }),
      'utf8',
    );
    syncBuildAssets(root);
    expect(readFileSync(join(root, 'secret.txt'), 'utf8')).toBe('keep');
  });

  it('rejects cross-site mutations and sensitive playtest files', async () => {
    writeFileSync(join(root, '.env'), 'OPENAI_API_KEY=secret\n');
    writeFileSync(join(root, '.gamedream', 'session.json'), '{"secret":true}\n');
    const studio = await startStudioServer({
      projectDir: root,
      port: 0,
      comfyui: { url: 'http://127.0.0.1:1', workflow: join(root, 'missing.json') },
    });
    try {
      expect((await fetch(`${studio.url}/play/.env`)).status).toBe(404);
      expect((await fetch(`${studio.url}/play/.gamedream/session.json`)).status).toBe(404);
      expect((await fetch(`${studio.url}/play/node_modules/phaser/index.js`)).status).toBe(404);
      expect((await fetch(`${studio.url}/api/project/screenshot?file=.env`)).status).toBe(404);

      const crossSite = await fetch(`${studio.url}/api/playtest/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({}),
      });
      expect(crossSite.status).toBe(403);

      const plain = await fetch(`${studio.url}/api/playtest/stop`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({}),
      });
      expect(plain.status).toBe(415);

      const allowed = await fetch(`${studio.url}/api/playtest/stop`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: new URL(studio.url).origin,
        },
        body: JSON.stringify({}),
      });
      expect(allowed.status).toBe(200);
    } finally {
      await studio.close();
    }
  });
});
