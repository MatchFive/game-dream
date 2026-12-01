import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectAgentMetrics,
  diagnoseAgentMetrics,
  formatAgentMetrics,
} from '../src/agent-metrics.js';

/**
 * 执行分析体系的地基。
 *
 * 这些断言全部来自一轮真实运行（400 步 / 669 次调用 / 只有 1 个文件真的变了）：
 * 读预算拒绝、同参重复、路径不存在、写进镜像目录——每一条都必须在报告里
 * 单独成类，否则"成功率 63%"这种总分会把病因盖掉。
 */
function project(): string {
  return mkdtempSync(join(tmpdir(), 'gamedream metrics '));
}

const line = (value: Record<string, unknown>): string => JSON.stringify(value);

function writeBatch(
  root: string,
  batch: {
    id: string;
    requestId?: string;
    prompt?: string;
    rounds: Array<{
      id: string;
      steps?: number;
      finished?: boolean;
      reason?: string;
      events?: Array<Record<string, unknown>>;
      startedAt?: string;
      finishedAt?: string;
    }>;
  },
): void {
  const dir = join(root, '.gamedream', 'studio', 'agent', batch.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'batch.json'),
    JSON.stringify({
      id: batch.id,
      ...(batch.requestId ? { requestId: batch.requestId } : {}),
      prompt: batch.prompt ?? '修一个 bug',
      maxSteps: 400,
      createdAt: '2026-12-01T12:00:00.000Z',
      candidates: batch.rounds.map((round, index) => ({
        id: round.id,
        index: index + 1,
        status: round.finished ? 'succeeded' : 'failed',
        ...(round.startedAt ? { startedAt: round.startedAt } : {}),
        ...(round.finishedAt ? { finishedAt: round.finishedAt } : {}),
        report: {
          steps: round.steps ?? 0,
          finished: Boolean(round.finished),
          ...(round.reason ? { reason: round.reason } : {}),
          missingMarkers: [],
          verify: { gates: { G1: { status: 'pass' }, G2: { status: 'fail' } } },
        },
      })),
    }),
    'utf8',
  );
  const sessions = join(root, '.gamedream', 'studio', 'sessions');
  mkdirSync(sessions, { recursive: true });
  for (const round of batch.rounds) {
    writeFileSync(
      join(sessions, `${round.id}.jsonl`),
      (round.events ?? []).map(line).join('\n'),
      'utf8',
    );
  }
}

describe('agent metrics', () => {
  it('classifies every wasted call and counts real writes vs mirror writes', () => {
    const root = project();
    writeBatch(root, {
      id: 'agent-a',
      requestId: 'request-2',
      rounds: [{
        id: 'agent-a-1',
        steps: 5,
        reason: 'max-steps',
        events: [
          { type: 'step/start', step: 1 },
          { type: 'tool/result', tool: 'read_file', ok: false, content: 'not a file: .gamedream/modules/x/src/a.gd\nClosest existing paths:\n  modules/x/src/a.gd' },
          { type: 'step/start', step: 2 },
          { type: 'tool/result', tool: 'list_files', ok: false, content: 'Read budget exhausted for this turn: 10+ steps of reading without a single edit.' },
          { type: 'step/start', step: 3 },
          { type: 'tool/result', tool: 'read_file', ok: false, content: 'read_file 用完全相同的参数已经试过 3 次（最早在第 2 步）。' },
          { type: 'step/start', step: 4 },
          { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 900 bytes to .gamedream/modules/x/src/arena.gd (+33 −3 lines)' },
          { type: 'step/start', step: 5 },
          { type: 'tool/result', tool: 'edit_file', ok: true, content: 'edited modules/x/src/survivor.gd (1 match) (+2 −0 lines)' },
          { type: 'turn/end', finished: false, steps: 5, reason: 'max-steps' },
        ],
      }],
    });

    const metrics = collectAgentMetrics(root);
    expect(metrics.totals.rounds).toBe(1);
    const [round] = metrics.rounds;
    expect(round.calls).toBe(5);
    expect(round.failed).toBe(3);
    expect(round.waste.missingPath).toBe(1);
    expect(round.waste.readBudget).toBe(1);
    expect(round.waste.dupCall).toBe(1);
    // 写两次：一次进镜像（无效），一次进真实源码
    expect(round.writes).toBe(2);
    expect(round.mirrorWrites).toBe(1);
    expect(round.effectiveWrites).toBe(1);
    expect(round.firstChangeStep).toBe(4);
    expect(round.files.map((file) => file.path)).toContain('modules/x/src/survivor.gd');
    expect(metrics.waste.readBudget).toBe(1);
    // 镜像写入必须是高危项：它对游戏零影响，却看起来"成功了"
    const high = diagnoseAgentMetrics(metrics).filter((finding) => finding.severity === 'high');
    expect(high.map((finding) => finding.title)).toContain('有写入落在工具链镜像目录，对游戏零影响');
  });


  it('counts only the kit mirror as mirror writes, not every .gamedream file', () => {
    const root = project();
    writeBatch(root, {
      id: 'agent-e',
      rounds: [{
        id: 'agent-e-1',
        steps: 3,
        reason: 'max-steps',
        events: [
          { type: 'step/start', step: 1 },
          { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 10 bytes to .gamedream/art-index.json (+1 −0 lines)' },
          { type: 'step/start', step: 2 },
          { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 10 bytes to .gamedream/templates/t/template.yaml (+1 −0 lines)' },
          { type: 'step/start', step: 3 },
          { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 10 bytes to game/player.gd (+1 −0 lines)' },
          { type: 'turn/end', finished: false, steps: 3, reason: 'max-steps' },
        ],
      }],
    });
    const round = collectAgentMetrics(root).rounds[0];
    // 索引文件是合法的可写状态，不该算作"写到镜像里白干"
    expect(round.mirrorWrites).toBe(1);
    expect(round.effectiveWrites).toBe(2);
  });

  it('reports per-tool success rates and the outcome distribution', () => {
    const root = project();
    writeBatch(root, {
      id: 'agent-b',
      rounds: [
        {
          id: 'agent-b-1',
          steps: 3,
          finished: true,
          events: [
            { type: 'step/start', step: 1 },
            { type: 'tool/result', tool: 'read_file', ok: true, content: 'lines 1-2 of 2' },
            { type: 'step/start', step: 2 },
            { type: 'tool/result', tool: 'read_file', ok: false, content: 'not a file: nope.gd' },
            { type: 'step/start', step: 3 },
            { type: 'tool/result', tool: 'write_file', ok: true, content: 'Wrote 10 bytes to game/player.gd (+4 −0 lines)' },
            { type: 'turn/end', finished: true, steps: 3, reason: 'finished' },
          ],
        },
        {
          id: 'agent-b-2',
          steps: 4,
          reason: 'stalled',
          events: [
            { type: 'step/start', step: 1 },
            { type: 'tool/result', tool: 'read_file', ok: true, content: 'lines 1-1 of 1' },
            { type: 'turn/end', finished: false, steps: 4, reason: 'stalled' },
          ],
        },
      ],
    });

    const metrics = collectAgentMetrics(root);
    expect(metrics.totals.finished).toBe(1);
    expect(metrics.outcomes).toMatchObject({ finished: 1, stalled: 1 });
    const readFile = metrics.byTool.find((tool) => tool.tool === 'read_file');
    expect(readFile).toMatchObject({ calls: 3, ok: 2, failed: 1 });
    expect(readFile?.okRate).toBeCloseTo(2 / 3, 5);
    expect(diagnoseAgentMetrics(metrics).map((finding) => finding.title))
      .toContain('有轮次在空转（连续多步没有改动文件）');
  });

  it('filters by request and prints a readable report', () => {
    const root = project();
    writeBatch(root, {
      id: 'agent-c',
      requestId: 'request-1',
      rounds: [{ id: 'agent-c-1', steps: 2, reason: 'max-steps', events: [] }],
    });
    writeBatch(root, {
      id: 'agent-d',
      requestId: 'request-2',
      rounds: [{ id: 'agent-d-1', steps: 9, reason: 'max-steps', events: [] }],
    });

    const onlyFirst = collectAgentMetrics(root, { requestId: 'request-1' });
    expect(onlyFirst.rounds.map((round) => round.id)).toEqual(['agent-c']);

    const text = formatAgentMetrics(collectAgentMetrics(root, { limit: 1 }));
    expect(text).toContain('Agent 执行报告');
    expect(text).toContain('agent-d');
    expect(text).not.toContain('agent-c-1');
  });
});
