import { mkdirSync, writeFileSync } from 'node:fs';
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

/**
 * 新标记要登记成验收点。
 *
 * 现场：加完连杀奖励，三个 STREAK 标记都打印了、verify 也过了，但
 * `game/game.manifest.json` 的 acceptance.markers 还是原来那 13 个——下一轮读到的
 * 清单里没有它们，于是没人知道这三个标记是验收项。
 *
 * 只在"本次新增"时提示：这个项目历史上还有 34 个未登记的标记，不该反复唠叨。
 */
describe('undeclared new markers', () => {
  const runGame = TOOLS.find((tool) => tool.name === 'run_game')!;

  const projectWithManifest = (markers: string[]): string => {
    const outDir = join(makeTempDir('gamedream undeclared '), 'proj');
    mkdirSync(join(outDir, 'game'), { recursive: true });
    writeFileSync(
      join(outDir, 'game', 'game.manifest.json'),
      JSON.stringify({ acceptance: { markers } }),
      'utf8',
    );
    return outDir;
  };

  it('points at a new marker that the manifest does not declare', async () => {
    const outDir = projectWithManifest(['GAMEDREAM_BOOT_OK']);
    // 先建立基线
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    // 这次多了 STREAK_3，但 manifest 没登记
    const after = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_STREAK_3\n'),
    );
    expect(after.output).toContain('not declared in game/game.manifest.json');
    expect(after.output).toContain('GAMEDREAM_STREAK_3');
  });

  it('stays quiet when the new marker is already declared', async () => {
    const outDir = projectWithManifest(['GAMEDREAM_BOOT_OK', 'GAMEDREAM_STREAK_3']);
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    const after = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_STREAK_3\n'),
    );
    expect(after.output).not.toContain('not declared');
  });

  it('does not nag about it again on the next run', async () => {
    const outDir = projectWithManifest(['GAMEDREAM_BOOT_OK']);
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_STREAK_3\n'));
    const third = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_STREAK_3\n'),
    );
    // 基线已经更新过，第二次不该再说"新增未登记"
    expect(third.output).not.toContain('not declared');
  });
});

/**
 * 同一个标记跑不出来时，别让它靠"再跑一趟"自我安慰。
 *
 * 现场：为了一个不肯出现的标记，一轮里跑了 6 次 run_game（300/900/1200/1500/2200/3000 帧），
 * 标记集合一动不动；间隙里还在改 autoplay 走位、调敌人伤害，想让标记"跑出来"。
 */
describe('run_game marker progress', () => {
  const runGame = TOOLS.find((tool) => tool.name === 'run_game')!;

  it('says frames are not the variable after three runs without a new marker', async () => {
    const outDir = project();
    const same = 'GAMEDREAM_BOOT_OK\nGAMEDREAM_SHIELD_FULL\n';
    await runGame.run({ frames: 900 }, context(outDir, same));
    await runGame.run({ frames: 1500 }, context(outDir, same));
    await runGame.run({ frames: 2200 }, context(outDir, same));
    // 第一趟建立基线，之后三趟一动不动才开口
    const fourth = await runGame.run({ frames: 2700 }, context(outDir, same));
    expect(fourth.output).toContain('runs in a row produced no new marker');
    expect(fourth.output).toContain('frames 900/1500/2200/2700');
    // 要点名"改玩法凑标记"是错的，否则它只会换个方式硬凑
    expect(fourth.output).toContain('Do not change gameplay, autoplay/targeting');
  });

  it('stays quiet while each run still finds something new', async () => {
    const outDir = project();
    await runGame.run({ frames: 300 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    const second = await runGame.run(
      { frames: 900 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_BOSS\n'),
    );
    const third = await runGame.run(
      { frames: 1500 },
      context(outDir, 'GAMEDREAM_BOOT_OK\nGAMEDREAM_BOSS\nGAMEDREAM_WIN\n'),
    );
    expect(second.output).not.toContain('runs in a row produced no new marker');
    expect(third.output).not.toContain('runs in a row produced no new marker');
  });

  it('does not count a crashed run as "no new marker"', async () => {
    const outDir = project();
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    await runGame.run({ frames: 900 }, context(outDir, 'GAMEDREAM_BOOT_OK\n'));
    const crashed = await runGame.run({ frames: 900 }, {
      outDir,
      projectDir: outDir,
      skill: 'survivor-demo',
      runner: {
        async run(_command, args) {
          if (args[0] === '--version') return { exitCode: 0, stdout: '4.4.1.stable.official\n', stderr: '' };
          return { exitCode: 1, stdout: 'GAMEDREAM_BOOT_OK\n', stderr: 'SCRIPT ERROR' };
        },
      },
    } as never);
    // 跑崩是另一类问题：先修崩溃，不要混进"标记没出现"
    expect(crashed.output).not.toContain('runs in a row produced no new marker');
  });
});
