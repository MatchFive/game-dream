import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from '@gamedream/testing';
import type { CommandRunner } from '@gamedream/godot';
import type { ModelProvider } from '@gamedream/agent';
import {
  developCandidates,
  developCommand,
  loadDevelopmentCase,
  TOOLS,
} from '../src/commands/develop.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));

const fakeGodot: CommandRunner = {
  async run(_command, args) {
    if (args[0] === '--version') {
      return { exitCode: 0, stdout: '4.4.1.stable.official\n', stderr: '' };
    }
    return {
      exitCode: 0,
      stdout:
        'GAMEDREAM_BOOT_OK\nGAMEDREAM_SURVIVOR_SPAWN\nGAMEDREAM_SURVIVOR_LEVEL\nGAMEDREAM_UPGRADE\nGAMEDREAM_BOSS\nGAMEDREAM_BOSS_PHASE\nGAMEDREAM_WIN\n',
      stderr: '',
    };
  },
};

describe('development case', () => {
  it('loads a case and develops a project through tools', async () => {
    const developmentCase = loadDevelopmentCase(
      join(root, 'cases/development/survivor-demo.json'),
    );
    const outDir = join(makeTempDir('gamedream develop '), 'survivor-demo');
    const report = await developCommand({
      prompt: developmentCase.prompt,
      outDir,
      skillsDir: join(root, 'skills'),
      skill: developmentCase.skill,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 7,
    });
    expect(report.finished).toBe(true);
    // 剧本也走"先拆计划再动手"：todo_write → scaffold → verify → 勾掉 → finish
    expect(report.actions).toEqual(['todo_write', 'scaffold', 'verify', 'todo_write', 'review_diff', 'finish']);
    expect(report.plan.every((item) => item.status === 'done')).toBe(true);
    expect(report.verify.gates.G1.status).toBe('pass');
    expect(report.verify.gates.G2.status).toBe('pass');
    expect(report.verify.gates.G3.status).toBe('pass');
    expect(existsSync(join(outDir, 'game/_generated/main.tscn'))).toBe(true);
    expect(existsSync(join(outDir, 'gamedream.yaml'))).toBe(true);
  }, 30_000);

  it('generates and selects among candidates', async () => {
    const developmentCase = loadDevelopmentCase(
      join(root, 'cases/development/survivor-demo.json'),
    );
    const outDir = join(makeTempDir('gamedream candidates '), 'run');
    const report = await developCandidates({
      prompt: developmentCase.prompt,
      outDir,
      skillsDir: join(root, 'skills'),
      skill: developmentCase.skill,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 7,
      candidates: 2,
    });
    expect(report.candidates).toHaveLength(2);
    expect(report.selected.score).toBeGreaterThanOrEqual(report.candidates[1].score);
    expect(report.selected.report.finished).toBe(true);
    expect(existsSync(report.selected.report.sessionPath)).toBe(true);
  }, 30_000);

  it('streams structured events and resolves Studio approvals', async () => {
    const developmentCase = loadDevelopmentCase(
      join(root, 'cases/development/survivor-demo.json'),
    );
    const outDir = join(makeTempDir('gamedream events '), 'survivor-demo');
    const eventsFile = join(outDir, 'events.jsonl');
    const approvalDir = join(outDir, 'approvals');
    const running = developCommand({
      prompt: developmentCase.prompt,
      outDir,
      skillsDir: join(root, 'skills'),
      skill: developmentCase.skill,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 7,
      eventsFile,
      approvalDir,
      runId: 'events-test',
      askTools: ['scaffold'],
    });
    let requestFile = '';
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (existsSync(approvalDir)) {
        const name = readdirSync(approvalDir).find((entry) => entry.endsWith('.request.json'));
        if (name) {
          requestFile = join(approvalDir, name);
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(requestFile).not.toBe('');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as { id: string };
    writeFileSync(
      join(approvalDir, `${request.id}.decision.json`),
      JSON.stringify({ allowed: true }),
      'utf8',
    );
    const report = await running;
    expect(report.finished).toBe(true);
    const events = readFileSync(eventsFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string });
    const types = events.map((event) => event.type);
    expect(types).toContain('run/start');
    expect(types).toContain('approval/request');
    expect(types).toContain('approval/decision');
    expect(types).toContain('permission/audit');
    expect(types).toContain('tool/start');
    expect(types).toContain('tool/end');
    expect(types).toContain('session/event');
    expect(types).toContain('run/end');
  }, 30_000);

  it('refuses to touch files before a plan exists', async () => {
    // 硬闸：没有 todo_write 就改文件一律拒绝。提醒管不住模型，闸门才管得住。
    const outDir = join(makeTempDir('gamedream plan-gate '), 'survivor-demo');
    let turn = 0;
    const provider: ModelProvider = {
      name: 'plan-gate',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'call_1',
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'modules/system.survivor/src/survivor.gd',
                old_string: 'func _ready() -> void:',
                new_string: 'func _ready() -> void://n//tprint("changed")',
              }),
            }],
            usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'call_2', name: 'finish', arguments: '{}' }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    const report = await developCommand({
      prompt: '在 HUD 上加天劫倒计时，并让 Boss 在破境后消失',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 2,
      allowMissingEngine: true,
    });
    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; ok?: boolean; content?: string });
    const blocked = events.find((event) => event.type === 'tool/result' && event.tool === 'edit_file');
    expect(blocked?.ok).toBe(false);
    expect(blocked?.content ?? '').toContain('Call todo_write first');
  }, 30_000);

  it('asks for the plan in the language of the request', async () => {
    // 左栏直接显示这些步骤标题，中文需求配英文步骤等于没翻译。
    const outDir = join(makeTempDir('gamedream plan-lang '), 'survivor-demo');
    let system = '';
    const provider: ModelProvider = {
      name: 'capture-system',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage(request) {
        system = request.messages.find((message) => message.role === 'system')?.content ?? '';
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'finish', arguments: '{}' }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '在 HUD 上加一个天劫倒计时',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 1,
    });
    expect(system).toContain('same language as the request');
  }, 30_000);

  it('rejects finish until every acceptance item has evidence', async () => {
    const outDir = join(makeTempDir('gamedream accept '), 'survivor-demo');
    const attempts: Array<Record<string, unknown>> = [
      { summary: '做完了' },
      { summary: '做完了', acceptance: [{ item: '闸门通过', evidence: 'G1/G2/G3 pass' }] },
      { summary: '做完了', acceptance: [
        { item: '闸门通过', evidence: 'G1/G2/G3 pass' },
        { item: 'HUD 有天劫倒计时', evidence: 'survivor.gd::_build_hud' },
      ] },
    ];
    let turn = 0;
    const provider: ModelProvider = {
      name: 'acceptance-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const args = attempts[Math.min(turn, attempts.length - 1)];
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: 'finish', arguments: JSON.stringify(args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '在天劫上再做点事',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 3,
      allowMissingEngine: true,
      acceptance: ['闸门通过', 'HUD 有天劫倒计时'],
    });
    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; ok?: boolean; content?: string });
    const finishes = events.filter((event) => event.type === 'tool/result' && event.tool === 'finish');
    expect(finishes).toHaveLength(3);
    expect(finishes[0]?.ok).toBe(false);
    expect(finishes[0]?.content ?? '').toContain('acceptance');
    expect(finishes[1]?.ok).toBe(false);
    expect(finishes[1]?.content ?? '').toContain('HUD 有天劫倒计时');
    expect(finishes[2]?.ok).toBe(true);
  }, 30_000);

  it('asks for a new plan when the same tool fails twice', async () => {
    const outDir = join(makeTempDir('gamedream replan '), 'survivor-demo');
    // 先有计划（否则被"先写清单"那条闸拦住，测不到重规划闸）
    // 用 edit_file 制造两次失败：compose 现在会因"镜像缺失"被裁掉（AS45），
    // 拿它当失败样本会变成 unknown tool，测不到重规划闸。
    const steps = ['todo_write', 'edit_file', 'edit_file', 'write_file', 'todo_write', 'write_file', 'finish'];
    let turn = 0;
    const provider: ModelProvider = {
      name: 'replan-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const step = steps[Math.min(turn, steps.length - 1)] ?? 'finish';
        turn += 1;
        // 第一次是初始计划，第二次是"失败后修订"——内容必须真的不同，否则不算改过计划
        const args: Record<string, unknown> = step === 'todo_write'
          ? { items: turn <= 1
            ? [{ title: '改 HUD 尺寸', status: 'active' }]
            : [{ title: '拆小：只改 HUD', status: 'active' }] }
          : step === 'edit_file'
            // 两个不同路径都不存在：各自失败，且不会被判成同参重复
            ? { path: `missing-${turn}.txt`, old_string: 'a', new_string: 'b' }
            : step === 'write_file'
              ? { path: 'notes.txt', content: 'x' }
              : step === 'finish'
                ? { summary: 'done', acceptance: [] }
                : {};
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step, arguments: JSON.stringify(args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '做一个会失败两次的改动',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 7,
      allowMissingEngine: true,
    });
    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; ok?: boolean; content?: string });
    const writes = events.filter((event) => event.type === 'tool/result' && event.tool === 'write_file');
    // 第一次 write_file 被"先改计划"拦下；todo_write 之后再写就放行
    expect(writes[0]?.ok).toBe(false);
    expect(writes[0]?.content ?? '').toContain('already failed twice');
    expect(writes[1]?.ok).toBe(true);
  }, 30_000);

  it('runs the game headless and reports the markers it printed', async () => {
    const outDir = join(makeTempDir('gamedream run-game '), 'survivor-demo');
    let output = '';
    const provider: ModelProvider = {
      name: 'run-game-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        // 先写计划，再跑一次游戏读标记，最后收工
        const calls = [
          { name: 'todo_write', arguments: JSON.stringify({ items: [{ title: '跑一次看标记', status: 'active' }] }) },
          { name: 'run_game', arguments: JSON.stringify({ frames: 200 }) },
          { name: 'finish', arguments: JSON.stringify({ summary: 'done', acceptance: [] }) },
        ];
        const call = calls[Math.min(callCount, calls.length - 1)];
        callCount += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${callCount}`, name: call.name, arguments: call.arguments }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    let callCount = 0;
    await developCommand({
      prompt: '确认标记都在',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 3,
      allowMissingEngine: true,
    });
    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; ok?: boolean; content?: string });
    output = events.find((event) => event.type === 'tool/result' && event.tool === 'run_game')?.content ?? '';
    expect(output).toContain('markers (');
    expect(output).toContain('GAMEDREAM_BOOT_OK');
    expect(output).toContain('GAMEDREAM_SURVIVOR_SPAWN');
  }, 30_000);

  it('will not finish with an unreviewed diff', async () => {
    const outDir = join(makeTempDir('gamedream review '), 'survivor-demo');
    let turn = 0;
    const provider: ModelProvider = {
      name: 'review-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const steps = [
          { name: 'todo_write', args: { items: [{ title: '写一行', status: 'active' }] } },
          { name: 'write_file', args: { path: 'notes.txt', content: 'hello\nworld\n' } },
          { name: 'finish', args: { summary: 'done', acceptance: [] } },
          { name: 'review_diff', args: {} },
          { name: 'finish', args: { summary: 'done', acceptance: [] } },
        ];
        const step = steps[Math.min(turn, steps.length - 1)]!;
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step.name, arguments: JSON.stringify(step.args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '写一行东西',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 5,
      allowMissingEngine: true,
    });
    const results = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; ok?: boolean; content?: string })
      .filter((event) => event.type === 'tool/result');
    const finishes = results.filter((event) => event.tool === 'finish');
    expect(finishes[0]?.ok).toBe(false);
    expect(finishes[0]?.content ?? '').toContain('not been reviewed');
    const review = results.find((event) => event.tool === 'review_diff');
    expect(review?.ok).toBe(true);
    expect(review?.content ?? '').toContain('notes.txt');
    expect(finishes[1]?.ok).toBe(true);
  }, 30_000);

  it('reports how many lines a write changed', async () => {
    /**
     * 会话里"wrote 3200 bytes"说明不了改了多少行——新建空文件和重写 400 行长得一样。
     * 工具结果里带上 `(+N −M)`，前端才有东西可显示。
     */
    const outDir = join(makeTempDir('gamedream lines '), 'survivor-demo');
    let turn = 0;
    const provider: ModelProvider = {
      name: 'line-stats-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const steps = [
          { name: 'todo_write', args: { items: [{ title: '建文件再加一行', status: 'active' }] } },
          { name: 'write_file', args: { path: 'notes.txt', content: 'a\nb\nc' } },
          { name: 'write_file', args: { path: 'notes.txt', content: 'a\nb\nc\nd' } },
          { name: 'review_diff', args: {} },
          { name: 'finish', args: { summary: 'done', acceptance: [] } },
        ];
        const step = steps[Math.min(turn, steps.length - 1)]!;
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step.name, arguments: JSON.stringify(step.args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '写一个三行文件，再加一行',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 6,
      allowMissingEngine: true,
    });
    const writes = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; content?: string })
      .filter((event) => event.type === 'tool/result' && event.tool === 'write_file')
      .map((event) => event.content ?? '');
    expect(writes[0]).toContain('(new file, +3 lines)');
    // 已存在的文件再写：只多了一行，不是"又新建了 4 行"
    expect(writes[1]).toContain('(+1');
    expect(writes[1]).toContain('−0 lines)');
  }, 30_000);

  it('asks the agent to close out when the step budget is nearly used', async () => {
    const outDir = join(makeTempDir('gamedream closing '), 'survivor-demo');
    let turn = 0;
    const provider: ModelProvider = {
      name: 'closing-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        turn += 1;
        // 必须先真的改过文件（mutated），否则催收尾没有意义
        const step = turn === 1
          ? { name: 'todo_write', args: { items: [{ title: '只剩这一步', status: 'active' }] } }
          : turn === 2
            ? { name: 'write_file', args: { path: 'notes.txt', content: 'x\n' } }
            : turn === 3
              ? { name: 'verify', args: {} }
              : { name: 'list_files', args: { path: '.' } };
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step.name, arguments: JSON.stringify(step.args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '做一个收尾测试',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 6,
      allowMissingEngine: true,
    });
    const nudges = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; content?: string })
      .filter((event) => event.type === 'user/message' && (event.content ?? '').includes('Step budget is nearly used'));
    expect(nudges).toHaveLength(1);
  }, 30_000);

  it('can list and import art from the configured library', async () => {
    const root = makeTempDir('gamedream art ');
    const outDir = join(root, 'game');
    mkdirSync(outDir, { recursive: true });
    const artDir = join(root, 'art');
    mkdirSync(artDir, { recursive: true });
    // 一个最小 PNG 头就够：这个工具只做复制，不解码
    writeFileSync(join(artDir, 'Meadow_01.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    let turn = 0;
    const provider: ModelProvider = {
      name: 'art-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const steps = [
          { name: 'todo_write', args: { items: [{ title: '导入地面图', status: 'active' }] } },
          { name: 'list_art', args: {} },
          { name: 'import_art', args: { from: join(artDir, 'Meadow_01.png'), to: 'assets/ground/meadow.png' } },
          { name: 'review_diff', args: {} },
          { name: 'finish', args: { summary: 'art imported', acceptance: [] } },
        ];
        const step = steps[Math.min(turn, steps.length - 1)]!;
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step.name, arguments: JSON.stringify(step.args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '把地面图导进来',
      outDir,
      skillsDir: join('skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 5,
      allowMissingEngine: true,
      artDir,
    });
    expect(existsSync(join(outDir, 'assets', 'ground', 'meadow.png'))).toBe(true);
    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; ok?: boolean; content?: string });
    const listed = events.find((event) => event.type === 'tool/result' && event.tool === 'list_art');
    expect(listed?.content ?? '').toContain('Meadow_01.png');
    const imported = events.find((event) => event.type === 'tool/result' && event.tool === 'import_art');
    expect(imported?.ok).toBe(true);
  }, 30_000);

  it('searches the art index by meaning instead of reading it whole', async () => {
    const root = makeTempDir('gamedream find-art ');
    const outDir = join(root, 'game');
    mkdirSync(join(outDir, '.gamedream'), { recursive: true });
    writeFileSync(
      join(outDir, '.gamedream', 'art-index.json'),
      JSON.stringify({
        sheets: [{
          file: 'Meadow_01.png',
          sprites: [
            { x: 12, y: 4, w: 673, h: 385, kind: 'terrain', label: '野花花园地块', tags: ['meadow', '草地'] },
            { x: 300, y: 20, w: 88, h: 93, kind: 'tree', label: '紫黑枯树', tags: ['tree'] },
          ],
        }],
      }),
      'utf8',
    );
    const found: string[] = [];
    let turn = 0;
    const provider: ModelProvider = {
      name: 'find-art-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const steps = [
          { name: 'todo_write', args: { items: [{ title: '找地面', status: 'active' }] } },
          { name: 'find_art', args: { kind: 'terrain', text: '草地' } },
          { name: 'write_file', args: { path: 'notes.txt', content: 'x' } },
          { name: 'review_diff', args: {} },
          { name: 'finish', args: { summary: 'ok', acceptance: [] } },
        ];
        const step = steps[Math.min(turn, steps.length - 1)]!;
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step.name, arguments: JSON.stringify(step.args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '找一块草地',
      outDir,
      skillsDir: join('skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 5,
      allowMissingEngine: true,
    });
    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; content?: string });
    const hit = events.find((event) => event.type === 'tool/result' && event.tool === 'find_art');
    found.push(hit?.content ?? '');
    expect(found[0]).toContain('rect=12,4,673,385');
    expect(found[0]).toContain('野花花园地块');
    // kind=terrain 时不该出现树
    expect(found[0]).not.toContain('紫黑枯树');
  }, 30_000);

  it('lists sprites from the library index instead of raw png names', async () => {
    /**
     * 场景：图是 Studio「入库」收进素材库的，索引在库根（共享索引），
     * 项目里那份根本没有。以前 list_art 只 readdir 列 PNG，agent 看到的是
     * "a1.png 240KB"——不知道里面是什么，只能不用素材。
     */
    const root = makeTempDir('gamedream list-art-index ');
    const outDir = join(root, 'game');
    const artDir = join(root, 'library');
    mkdirSync(join(outDir, '.gamedream'), { recursive: true });
    mkdirSync(artDir, { recursive: true });
    writeFileSync(
      join(artDir, '.gamedream-index.json'),
      JSON.stringify({
        source: artDir,
        sheets: [
          {
            file: 'ingested/a1.png',
            sprites: [
              { x: 0, y: 0, w: 560, h: 560, kind: 'prop', label: '白色蓬松小狗', tags: ['小狗', '贴纸'] },
            ],
          },
          {
            file: 'ingested/a2.png',
            sprites: [
              { x: 4, y: 8, w: 200, h: 200, kind: 'decoration', label: '蓝色卡通小猫', tags: ['小猫'] },
            ],
          },
        ],
      }),
      'utf8',
    );

    let turn = 0;
    const provider: ModelProvider = {
      name: 'list-art-index-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        const steps = [
          { name: 'todo_write', args: { items: [{ title: '看素材库', status: 'active' }] } },
          { name: 'list_art', args: {} },
          { name: 'find_art', args: { text: '小猫' } },
          { name: 'write_file', args: { path: 'notes.txt', content: 'x' } },
          { name: 'review_diff', args: {} },
          { name: 'finish', args: { summary: 'ok', acceptance: [] } },
        ];
        const step = steps[Math.min(turn, steps.length - 1)]!;
        turn += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${turn}`, name: step.name, arguments: JSON.stringify(step.args) }],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };

    await developCommand({
      prompt: '用素材库里的贴纸做个小场景',
      outDir,
      skillsDir: join('skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 6,
      allowMissingEngine: true,
      // 只给素材库目录：索引路径应由 CLI 自己在库根找到
      artDir,
    });

    const events = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; tool?: string; content?: string });
    const listed = events.find((event) => event.type === 'tool/result' && event.tool === 'list_art');
    expect(listed?.content ?? '').toContain('白色蓬松小狗');
    expect(listed?.content ?? '').toContain('2 sheets');
    // 索引里有的东西要按精灵报，不是按文件报
    expect(listed?.content ?? '').toContain('prop:');
    const found = events.find((event) => event.type === 'tool/result' && event.tool === 'find_art');
    // find_art 给绝对路径：下一步 import_art 直接拿去复制
    expect(found?.content ?? '').toContain(join(artDir, 'ingested/a2.png'));
    expect(found?.content ?? '').not.toContain('白色蓬松小狗');
  }, 30_000);

  it('stops a development run when the token budget is exceeded', async () => {
    const developmentCase = loadDevelopmentCase(
      join(root, 'cases/development/survivor-demo.json'),
    );
    const outDir = join(makeTempDir('gamedream budget '), 'survivor-demo');
    const eventsFile = join(outDir, 'events.jsonl');
    const provider: ModelProvider = {
      name: 'budget-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'scaffold', arguments: '{}' }],
          usage: { promptTokens: 2, completionTokens: 0, cachedTokens: 0 },
        };
      },
    };
    const report = await developCommand({
      prompt: developmentCase.prompt,
      outDir,
      skillsDir: join(root, 'skills'),
      skill: developmentCase.skill,
      provider,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 7,
      maxTokens: 1,
      eventsFile,
    });
    expect(report.finished).toBe(false);
    expect(report.budgetExceeded).toEqual({
      kind: 'total-tokens',
      limit: 1,
      used: 2,
    });
    const types = readFileSync(eventsFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types).toContain('run/budget');
  }, 30_000);

  it('stops a development run when the cost budget is exceeded', async () => {
    const developmentCase = loadDevelopmentCase(
      join(root, 'cases/development/survivor-demo.json'),
    );
    const outDir = join(makeTempDir('gamedream cost '), 'survivor-demo');
    const eventsFile = join(outDir, 'events.jsonl');
    const provider: ModelProvider = {
      name: 'cost-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'scaffold', arguments: '{}' }],
          usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0 },
        };
      },
    };
    const report = await developCommand({
      prompt: developmentCase.prompt,
      outDir,
      skillsDir: join(root, 'skills'),
      skill: developmentCase.skill,
      provider,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxSteps: 7,
      maxCostUsd: 0.01,
      pricing: {
        known: true,
        model: 'cost-test',
        source: 'env',
        promptPerMTok: 1000,
        completionPerMTok: 1000,
        cachedPerMTok: 1000,
      },
      eventsFile,
    });
    expect(report.finished).toBe(false);
    expect(report.budgetExceeded?.kind).toBe('cost');
    expect(report.usage.costUsd).toBeCloseTo(0.015);
    const types = readFileSync(eventsFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types).toContain('run/budget');
  }, 30_000);

  it('fails fast when a cost budget is requested without pricing', async () => {
    const developmentCase = loadDevelopmentCase(
      join(root, 'cases/development/survivor-demo.json'),
    );
    const outDir = join(makeTempDir('gamedream cost unknown '), 'survivor-demo');
    await expect(developCommand({
      prompt: developmentCase.prompt,
      outDir,
      skillsDir: join(root, 'skills'),
      skill: developmentCase.skill,
      providerKind: 'fake',
      env: { GODOT_BIN: 'godot' },
      runner: fakeGodot,
      maxCostUsd: 0.01,
      pricing: { known: false, model: 'mystery', source: 'unknown' },
    })).rejects.toThrow('cost pricing unavailable');
  });
});

describe('tool result semantics', () => {
  // 现场：0/7 计划步骤、16 步全在读文件。根因之一是三个工具把
  // "已经做过 / 这次没开"报成了 ok:false，模型当成"我操作错了"就反复重试。
  const context = (outDir: string, extra: Record<string, unknown> = {}) =>
    ({ outDir, projectDir: outDir, skill: 'survivor', ...extra }) as never;

  it('treats an already-scaffolded project as a no-op, not a failure', async () => {
    const outDir = join(makeTempDir('gamedream noop '), 'proj');
    mkdirSync(join(outDir, '.gamedream'), { recursive: true });
    writeFileSync(join(outDir, 'gamedream.yaml'), 'name: demo\n');

    const scaffold = TOOLS.find((tool) => tool.name === 'scaffold');
    expect(scaffold).toBeTruthy();
    const result = await scaffold!.run({}, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('noop');
    expect((result.data as { status?: string }).status).toBe('noop');
  });

  it('treats a missing art library as unavailable, not a failure', async () => {
    const outDir = join(makeTempDir('gamedream noart '), 'proj');
    mkdirSync(outDir, { recursive: true });
    const listArt = TOOLS.find((tool) => tool.name === 'list_art');
    expect(listArt).toBeTruthy();
    // context 里没有 artDir
    const result = await listArt!.run({}, context(outDir));
    expect(result.ok).toBe(true);
    expect((result.data as { status?: string }).status).toBe('unavailable');
  });

  it('lists what actually exists when a skill file is missing', async () => {
    const outDir = join(makeTempDir('gamedream noskill '), 'proj');
    mkdirSync(outDir, { recursive: true });
    const readSkill = TOOLS.find((tool) => tool.name === 'read_skill');
    // 用真实存在的 skill，但指向一个不存在的文件：这才是"路径猜错"的真实场景
    const result = await readSkill!.run(
      { skill: 'survivor-demo', path: 'references/missing.md' },
      context(outDir, { skillsDir: join(root, 'skills') }),
    );
    expect(result.ok).toBe(false);
    // 只说"没找到"模型会再猜一个路径；带上目录里有什么，它才能一次改对
    expect(result.output).toContain('files available');
  });
});

/**
 * 路径错了要说清"对的在哪"。
 *
 * 现场 400 步里，18 次读 `.gamedream/modules/.../survivor.gd`（不存在）、
 * 12 次 compose（镜像缺了跑不了）、8 次成功写入全落在镜像目录里——
 * 游戏一点没变，人看到的是"400 步只动了一个文件"。
 */
describe('path errors are actionable', () => {
  const context = (outDir: string, extra: Record<string, unknown> = {}) =>
    ({ outDir, projectDir: outDir, skill: 'survivor-demo', ...extra }) as never;

  const project = () => {
    const outDir = join(makeTempDir('gamedream path '), 'proj');
    mkdirSync(join(outDir, 'modules', 'system.survivor', 'src'), { recursive: true });
    writeFileSync(
      join(outDir, 'modules', 'system.survivor', 'src', 'survivor.gd'),
      'extends Node\n',
      'utf8',
    );
    return outDir;
  };

  it('points at the project copy when the mirror path is read', async () => {
    const outDir = project();
    const read = TOOLS.find((tool) => tool.name === 'read_file')!;
    const result = await read.run(
      { path: '.gamedream/modules/system.survivor/src/survivor.gd' },
      context(outDir),
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain('not a file');
    expect(result.output).toContain('modules/system.survivor/src/survivor.gd');
    expect(result.output).toContain('mirror');
  });

  it('refuses to write into the kit mirror and names the real target', async () => {
    const outDir = project();
    const write = TOOLS.find((tool) => tool.name === 'write_file')!;
    const result = await write.run(
      { path: '.gamedream/modules/system.survivor/src/arena.gd', content: 'extends Node\n' },
      context(outDir),
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain('modules/system.survivor/src/arena.gd');
    // 真的没写进去：拒绝必须是拒绝，不能"骂完照写"
    expect(existsSync(join(outDir, '.gamedream', 'modules', 'system.survivor', 'src', 'arena.gd')))
      .toBe(false);
  });

  it('restores a missing kit mirror on scaffold noop so compose works again', async () => {
    const outDir = join(makeTempDir('gamedream mirror '), 'proj');
    mkdirSync(join(outDir, '.gamedream'), { recursive: true });
    writeFileSync(join(outDir, 'gamedream.yaml'), 'name: demo\n');
    const scaffold = TOOLS.find((tool) => tool.name === 'scaffold')!;
    const result = await scaffold.run({}, context(outDir, { skillsDir: join(root, 'skills') }));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('noop');
    expect(result.output).toContain('restored');
    expect(existsSync(join(outDir, '.gamedream', 'modules'))).toBe(true);
    expect(existsSync(join(outDir, '.gamedream', 'templates'))).toBe(true);
  });
});

/**
 * 镜像目录能列出来 ≠ 它是源码。
 *
 * 现场有一轮在两个目录之间来回看（第 1/39/45/65 步 list `.gamedream/modules/...`），
 * 因为上一轮的错误写入在那里留下了文件。列目录时必须说清楚。
 */
describe('mirror directory is labelled', () => {
  const context = (outDir: string) =>
    ({ outDir, projectDir: outDir, skill: 'survivor-demo' }) as never;

  it('says the mirror is not the game source', async () => {
    const outDir = join(makeTempDir('gamedream mirror list '), 'proj');
    mkdirSync(join(outDir, '.gamedream', 'modules', 'x', 'src'), { recursive: true });
    writeFileSync(join(outDir, '.gamedream', 'modules', 'x', 'src', 'a.gd'), 'extends Node\n', 'utf8');
    const listFiles = TOOLS.find((tool) => tool.name === 'list_files')!;
    const result = await listFiles.run({ path: '.gamedream/modules' }, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('kit mirror');
    expect(result.output).toContain('Never edit here');
    // 文件照列，只是前面多一句说明
    expect(result.output).toContain('x/src/a.gd');
  });

  it('stays quiet for real project directories', async () => {
    const outDir = join(makeTempDir('gamedream plain list '), 'proj');
    mkdirSync(join(outDir, 'modules', 'x'), { recursive: true });
    writeFileSync(join(outDir, 'modules', 'x', 'a.gd'), 'extends Node\n', 'utf8');
    const listFiles = TOOLS.find((tool) => tool.name === 'list_files')!;
    const result = await listFiles.run({ path: 'modules' }, context(outDir));
    expect(result.output).not.toContain('kit mirror');
  });
});

/**
 * 首条用户消息必须带项目地图和已有标记。
 *
 * 现场：session 自己拼了个精简版（只有需求 + 输出目录），而 loop 里那份带地图的
 * `initialUser` 被 `options.session ?? ...` 短路——模型从头到尾没见过项目地图，
 * 只能每次 grep GAMEDREAM_ 满仓库找标记，AS46 的地图一直是空转的。
 */
describe('initial user message', () => {
  it('carries the project map and the existing acceptance markers', async () => {
    const outDir = join(makeTempDir('gamedream prompt '), 'proj');
    mkdirSync(join(outDir, 'modules', 'system.survivor', 'src'), { recursive: true });
    mkdirSync(join(outDir, 'game'), { recursive: true });
    writeFileSync(join(outDir, 'modules', 'system.survivor', 'src', 'survivor.gd'), 'extends Node\n', 'utf8');
    writeFileSync(
      join(outDir, 'game', 'game.manifest.json'),
      JSON.stringify({ acceptance: { markers: ['GAMEDREAM_BOOT_OK', 'GAMEDREAM_WIN'] } }),
      'utf8',
    );

    // 不需要真的做事：这里只验证首条消息的内容
    const provider: ModelProvider = {
      name: 'prompt-test',
      async complete() {
        throw new Error('legacy complete should not be used');
      },
      async completeChatWithUsage() {
        return {
          content: '',
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        };
      },
    };
    await developCommand({
      prompt: '加一个 HUD 标签',
      outDir,
      skillsDir: join(root, 'skills'),
      skill: 'gdscript',
      provider,
      providerKind: 'fake',
      env: {},
      maxSteps: 4,
      allowMissingEngine: true,
    });

    const first = readFileSync(join(outDir, '.gamedream', 'session.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; content?: string })
      .find((event) => event.type === 'user/message');
    const text = first?.content ?? '';
    expect(text).toContain('Project map');
    expect(text).toContain('modules/system.survivor/src');
    expect(text).toContain('Acceptance markers this project already prints');
    expect(text).toContain('GAMEDREAM_BOOT_OK');
  });
});
