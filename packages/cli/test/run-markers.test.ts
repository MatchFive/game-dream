import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import type { CommandRunner } from '@gamedream/godot';
import { TOOLS } from '../src/commands/develop.js';

/**
 * run_game 要说清"标记有没有少"。
 *
 * 现场：一轮改完后跑了 5 次 run_game（450/200/5000/1200/300 帧）。因为
 * `game.manifest.json` 只登记 13 个验收标记，而实际打印 47–50 个，agent 对不上账，
 * 只能自己数——于是反复重跑。差集应该在工具这一侧算好。
 *
 * 帧数不同能触发的标记本来就不同，所以只在"跑得不比上次短"时才比较，
 * 否则会把"少跑几百帧"误报成"标记消失"。
 */
const runnerWith = (stdout: string): CommandRunner => ({
  async run(_command, args) {
    if (args[0] === '--version') {
      return { exitCode: 0, stdout: '4.4.1.stable.official\n', stderr: '' };
    }
    return { exitCode: 0, stdout, stderr: '' };
  },
});

function project(): string {
  const outDir = join(makeTempDir('gamedream markers '), 'proj');
  mkdirSync(outDir, { recursive: true });
  return outDir;
}

const context = (outDir: string, stdout: string) =>
  ({ outDir, projectDir: outDir, skill: 'survivor-demo', runner: runnerWith(stdout) }) as never;

describe('run_game marker diff', () => {
  const runGame = TOOLS.find((tool) => tool.name === 'run_game')!;

  it('says nothing on the first run, then reports nothing lost', async () => {
    const outDir = project();
    const first = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_WIN\n'),
    );
    expect(first.ok).toBe(true);
    expect(first.output).toContain('markers (2)');
    expect(first.output).not.toContain('vs last run');

    const second = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_WIN\n'),
    );
    expect(second.output).toContain('vs last run: nothing lost (2 → 2, unchanged)');
  });

  it('names the markers that disappeared', async () => {
    const outDir = project();
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_WIN\n'));
    const after = await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    expect(after.output).toContain('1 marker(s) GONE');
    expect(after.output).toContain('GAMEDREAM_WIN');
  });

  it('does not compare a shorter run', async () => {
    const outDir = project();
    await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_WIN\nGAMEDREAM_BOSS\n'),
    );
    // 只跑 200 帧当然打印得少，不能说"标记消失"
    const short = await runGame.run({ frames: 200 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    expect(short.output).toContain('ran fewer frames, not compared');
    expect(short.output).not.toContain('GONE');
  });

  it('reports markers added by the change', async () => {
    const outDir = project();
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    const after = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_HUD_OK\n'),
    );
    expect(after.output).toContain('added GAMEDREAM_HUD_OK');
  });
});
