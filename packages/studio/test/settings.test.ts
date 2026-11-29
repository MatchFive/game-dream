import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  findRunningStudio,
  projectInstancePort,
  readStudioLock,
  resolveWorkspaceDir,
  startStudioServer,
} from '../src/server.js';
import { listProjects } from '../src/projects.js';
import {
  loadStudioSettings,
  publicStudioSettings,
  saveStudioSettings,
  settingsPath,
} from '../src/settings.js';

function fakeCreateCli(root: string): string {
  const script = join(root, 'fake-create.mjs');
  writeFileSync(
    script,
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const index = process.argv.indexOf('--out');
const out = process.argv[index + 1];
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'project.godot'), '[application]\\nconfig/name="fixture"\\n');
writeFileSync(join(out, 'gamedream.yaml'), 'name: fixture\\n');
console.log(JSON.stringify({ outDir: out }));
`,
    'utf8',
  );
  return script;
}

describe('studio settings and projects', () => {
  it('keeps one server per workspace and hides itself once closed', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gamedream-lock-'));
    const project = join(workspace, 'game');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'project.godot'), '[application]\n');

    expect(findRunningStudio(project)).toBeUndefined();

    const studio = await startStudioServer({
      projectDir: project,
      host: '127.0.0.1',
      port: 0,
      lock: true,
    });
    const lock = findRunningStudio(join(workspace, 'nested', 'deep'));
    expect(lock?.port).toBe(studio.port);
    expect(lock?.workspaceDir).toBe(resolve(workspace));
    expect(readStudioLock(workspace)?.url).toBe(studio.url);

    // 子实例（打开项目时同进程起的那种）不该覆盖主实例的锁
    const child = await startStudioServer({
      projectDir: project,
      workspaceDir: workspace,
      host: '127.0.0.1',
      port: 0,
    });
    expect(readStudioLock(workspace)?.port).toBe(studio.port);
    await child.close();

    await studio.close();
    expect(findRunningStudio(project)).toBeUndefined();
  });

  it('creates a project in a chosen directory and engine, and can adopt an empty folder', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gamedream-newproject-'));
    const current = join(workspace, 'current');
    mkdirSync(current, { recursive: true });
    writeFileSync(join(current, 'project.godot'), '[application]\n');
    const studio = await startStudioServer({
      projectDir: current,
      workspaceDir: workspace,
      port: 0,
      cliEntry: fakeCreateCli(workspace),
    });
    try {
      // 指定目录 + 引擎：Web 走"只建空壳"，不假装生成了游戏
      const target = join(workspace, 'my-web-game');
      const created = await fetch(`${studio.url}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'my-web-game', engine: 'web', dir: target }),
      }).then((response) => response.json()) as {
        project: { engine: string; path: string };
        note?: string;
      };
      expect(created.project.engine).toBe('web');
      expect(created.project.path).toBe(target);
      expect(existsSync(join(target, 'index.html'))).toBe(true);
      expect(JSON.parse(readFileSync(join(target, '.gamedream', 'engine.json'), 'utf8')).engine)
        .toBe('web');

      // 中文目录名必须能用：以前强行 slug 成 a-z0-9 会变空串，报一句看不懂的 name is required
      const chinese = join(workspace, '城墙镇');
      const cjk = await fetch(`${studio.url}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '城墙镇', engine: 'web', dir: chinese }),
      }).then((response) => response.json()) as { project: { name: string; path: string } };
      expect(cjk.project.path).toBe(chinese);
      expect(existsSync(join(chinese, 'index.html'))).toBe(true);

      // 项目根和工作区分开：新建默认落到项目根，列表也扫它
      const projectsRoot = join(workspace, 'elsewhere');
      mkdirSync(projectsRoot, { recursive: true });
      await fetch(`${studio.url}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projects: { root: projectsRoot } }),
      });
      const inProjectsRoot = await fetch(`${studio.url}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'park-town', engine: 'web' }),
      }).then((response) => response.json()) as { project: { path: string } };
      expect(inProjectsRoot.project.path).toBe(join(projectsRoot, 'park-town'));
      const listed = await fetch(`${studio.url}/api/projects`).then((response) => response.json()) as {
        projectsRoot: string;
        projects: Array<{ path: string }>;
      };
      expect(listed.projectsRoot).toBe(projectsRoot);
      expect(listed.projects.some((project) => project.path === inProjectsRoot.project.path)).toBe(true);

      // 空目录：不指定引擎就打回，指定了就声明成该引擎的项目
      const blank = join(workspace, 'blank-folder');
      mkdirSync(blank, { recursive: true });
      const refused = await fetch(`${studio.url}/api/projects/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: blank }),
      });
      expect(refused.status).toBe(409);
      expect((await refused.json() as { needsEngine?: boolean }).needsEngine).toBe(true);

      const adopted = await fetch(`${studio.url}/api/projects/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: blank, engine: 'godot' }),
      }).then((response) => response.json()) as { project: { engine: string } };
      expect(adopted.project.engine).toBe('godot');
      expect(JSON.parse(readFileSync(join(blank, '.gamedream', 'engine.json'), 'utf8')).engine)
        .toBe('godot');
    } finally {
      await studio.close();
    }
  });

  it('gives a project one stable address and reuses the instance', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gamedream-stable-'));
    const project = join(workspace, 'stable-game');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'index.html'), '<!doctype html>', 'utf8');
    const studio = await startStudioServer({
      projectDir: project,
      workspaceDir: workspace,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const open = async (): Promise<string> =>
        ((await fetch(`${studio.url}/api/projects/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: project }),
        }).then((response) => response.json())) as { url: string }).url;

      const first = await open();
      const second = await open();
      // 同一个工程两次打开必须是同一个地址：以前每次都是新的随机端口
      expect(second).toBe(first);
      expect(first).toContain(String(projectInstancePort(resolve(project).toLowerCase())));

      // /p?path= 是不依赖端口的书签入口，直接 302 过去
      const redirect = await fetch(
        `${studio.url}/p?path=${encodeURIComponent(project)}`,
        { redirect: 'manual' },
      );
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get('location')).toBe(first);
    } finally {
      await studio.close();
    }
  }, 30_000);

  it('does not mistake a filesystem root for a workspace', () => {
    // 仓库落在盘符根下（F://game-dream）时，父目录是 F://，不是工作区；
    // 退回到项目目录，否则设置会写进 F://.gamedream 且设置页看起来永远是空的。
    expect(resolveWorkspaceDir('/repo')).toBe(resolve('/repo'));
    expect(resolveWorkspaceDir('/repo/game')).toBe(resolve('/repo'));
    expect(resolveWorkspaceDir('/repo/game', '/elsewhere')).toBe(resolve('/elsewhere'));
  });

  it('persists settings, keeps the API key private, and lists projects', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gamedream-workspace-'));
    const current = join(workspace, 'current');
    mkdirSync(current, { recursive: true });
    writeFileSync(join(current, 'project.godot'), '[application]\n');
    const cli = fakeCreateCli(workspace);
    const studio = await startStudioServer({
      projectDir: current,
      workspaceDir: workspace,
      port: 0,
      cliEntry: cli,
    });
    try {
      const initial = await fetch(`${studio.url}/api/settings`).then((response) => response.json()) as {
        workspace: string;
        settings: { model: { hasApiKey: boolean } };
      };
      expect(initial.workspace).toBe(workspace);
      expect(initial.settings.model.hasApiKey).toBe(false);

      const saved = await fetch(`${studio.url}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: { provider: 'openai', model: 'gpt-4o', baseUrl: 'https://example.test/v1', apiKey: 'secret' },
          image: { url: 'http://127.0.0.1:8188', workflow: 'C:/workflow.json' },
          engines: { godotBin: 'D:/godot.exe', unityBin: 'D:/unity/Editor' },
          agent: { skillsDirs: ['D:/skills'], mcpConfigs: ['D:/mcp.json'] },
        }),
      }).then((response) => response.json()) as {
        settings: {
          model: { hasApiKey: boolean; apiKey?: string };
          agent: { skillsDirs: string[]; mcpConfigs: string[] };
        };
      };
      expect(saved.settings.model.hasApiKey).toBe(true);
      expect(saved.settings.model.apiKey).toBeUndefined();
      expect(saved.settings.agent).toEqual({
        skillsDirs: ['D:/skills'],
        mcpConfigs: ['D:/mcp.json'],
      });
      const file = settingsPath(workspace);
      expect(existsSync(file)).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8')).model.apiKey).toBe('secret');

      const projects = await fetch(`${studio.url}/api/projects`).then((response) => response.json()) as {
        projects: Array<{ path: string }>;
      };
      expect(projects.projects.some((project) => project.path === current)).toBe(true);

      const create = await fetch(`${studio.url}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'new-game', prompt: 'a neon arena' }),
      }).then((response) => response.json()) as { project: { path: string } };
      expect(create.project.path).toBe(join(workspace, 'new-game'));
      expect(existsSync(join(create.project.path, 'project.godot'))).toBe(true);

      const opened = await fetch(`${studio.url}/api/projects/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: create.project.path }),
      }).then((response) => response.json()) as { url: string };
      const child = await fetch(opened.url);
      expect(child.status).toBe(200);

      const outside = mkdtempSync(join(tmpdir(), 'gamedream-outside-'));
      writeFileSync(join(outside, 'project.godot'), '[application]\n');
      const imported = await fetch(`${studio.url}/api/projects/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: outside }),
      });
      expect(imported.status).toBe(200);
      const importedBody = await imported.json() as {
        url: string;
        project: { engine: string; path: string };
      };
      expect(importedBody.project).toMatchObject({ engine: 'godot', path: outside });
      expect((await fetch(importedBody.url)).status).toBe(200);

      const unknown = mkdtempSync(join(tmpdir(), 'gamedream-unknown-'));
      const rejected = await fetch(`${studio.url}/api/projects/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: unknown }),
      });
      // 认不出引擎 → 409 + needsEngine，把选择权交回去，不猜
      expect(rejected.status).toBe(409);
      expect((await rejected.json() as { needsEngine?: boolean }).needsEngine).toBe(true);
    } finally {
      await studio.close();
    }
  });

  it('loads defaults and saves normalized settings without a workspace server', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gamedream-settings-'));
    const defaults = loadStudioSettings(workspace, {});
    const next = saveStudioSettings(workspace, defaults, {
      model: { provider: 'fake', model: 'fixture-model' },
      image: { url: 'http://localhost:8188' },
    });
    expect(next.model.provider).toBe('fake');
    expect(next.model.apiKey).toBe('');
    expect(publicStudioSettings(next).model).not.toHaveProperty('apiKey');
    expect(listProjects(workspace)).toEqual([]);
  });
});
