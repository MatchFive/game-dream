import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import type { CommandRunner } from '@gamedream/godot';
import { renderSelfReview, TOOLS } from '../src/commands/develop.js';

/**
 * 单文件长度预算。
 *
 * `survivor.gd` 3482 行、150 个函数，是 6 轮 agent 一轮轮叠出来的：谁都没被提醒过。
 * 后果是连锁的——读它要分页 15 次、改它要先定位、人也没法 review。
 * 预算是"提示"，不是闸门：已经超长的工程如果被卡住，就再也过不了 verify。
 */
const okGodot: CommandRunner = {
  async run(_command, args) {
    if (args[0] === '--version') return { exitCode: 0, stdout: '4.4.1.stable.official\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  },
};

const context = (outDir: string, extra: Record<string, unknown> = {}) =>
  ({ outDir, projectDir: outDir, skill: 'survivor-demo', runner: okGodot, ...extra }) as never;

function project(): string {
  return join(makeTempDir('gamedream budget '), 'proj');
}

const script = (lines: number): string =>
  Array.from({ length: lines }, (_, index) => (index === 0 ? 'extends Node' : `# line ${index}`)).join('\n');

describe('script line budget', () => {
  const writeFile = TOOLS.find((tool) => tool.name === 'write_file')!;

  it('warns once a script passes the 600-line budget', async () => {
    const outDir = project();
    const result = await writeFile.run(
      { path: 'modules/x/src/big.gd', content: script(700) },
      context(outDir),
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain('[size]');
    expect(result.output).toContain('over the 600-line budget');
  });

  it('gets firmer past twice the budget', async () => {
    const outDir = project();
    const result = await writeFile.run(
      { path: 'modules/x/src/huge.gd', content: script(1500) },
      context(outDir),
    );
    expect(result.output).toContain('2.5x the 600-line budget');
    expect(result.output).toContain('Do not add more code here');
  });

  it('stays quiet under budget', async () => {
    const outDir = project();
    const result = await writeFile.run(
      { path: 'modules/x/src/small.gd', content: script(120) },
      context(outDir),
    );
    expect(result.output).not.toContain('[size]');
  });

  it('honours GAMEDREAM_MAX_SCRIPT_LINES', async () => {
    const outDir = project();
    const result = await writeFile.run(
      { path: 'modules/x/src/mid.gd', content: script(300) },
      context(outDir, { env: { GAMEDREAM_MAX_SCRIPT_LINES: '200' } }),
    );
    expect(result.output).toContain('over the 200-line budget');
  });

  it('summarises oversized changed files in review_diff, after the diff is truncated', () => {
    const text = renderSelfReview(
      [{
        path: 'modules/system.survivor/src/survivor.gd',
        before: 'extends Node\n',
        after: script(900),
      }],
      [],
      600,
    );
    expect(text).toContain('[size] 1 changed script(s) over the 600-line budget');
    expect(text).toContain('modules/system.survivor/src/survivor.gd  900 lines');
  });
});
