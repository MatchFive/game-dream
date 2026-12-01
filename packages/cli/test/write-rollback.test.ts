import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import type { CommandRunner } from '@gamedream/godot';
import { TOOLS } from '../src/commands/develop.js';

/**
 * 写坏的 GDScript 必须回滚。
 *
 * 现场：15 次 `write_file` 产出无法解析的脚本，文件留在原地——项目从"能跑"变成
 * "不能跑"，而模型下一步在改别的地方，没人记得回来修。回滚让失败只损失这一笔写入。
 */
const brokenGodot: CommandRunner = {
  async run(_command, args) {
    if (args[0] === '--version') {
      return { exitCode: 0, stdout: '4.4.1.stable.official\n', stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: 'Parse Error: Expected end of statement at line 3' };
  },
};

const okGodot: CommandRunner = {
  async run(_command, args) {
    if (args[0] === '--version') {
      return { exitCode: 0, stdout: '4.4.1.stable.official\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  },
};

function project(): string {
  const outDir = join(makeTempDir('gamedream rollback '), 'proj');
  mkdirSync(join(outDir, 'modules', 'x', 'src'), { recursive: true });
  return outDir;
}

const context = (outDir: string, runner: CommandRunner) =>
  ({ outDir, projectDir: outDir, skill: 'survivor-demo', runner }) as never;

describe('write_file rollback', () => {
  const writeFile = TOOLS.find((tool) => tool.name === 'write_file')!;

  it('restores the previous content when the new script does not parse', async () => {
    const outDir = project();
    const target = join(outDir, 'modules', 'x', 'src', 'ok.gd');
    writeFileSync(target, 'extends Node\n\nfunc _ready() -> void:/n/tpass/n', 'utf8');

    const result = await writeFile.run(
      { path: 'modules/x/src/ok.gd', content: 'extends Node\nfunc _ready(\n' },
      context(outDir, brokenGodot),
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain('rolled back');
    expect(result.output).toContain('Parse Error');
    // 旧版本必须还在：这才是"项目仍然可运行"
    expect(readFileSync(target, 'utf8')).toContain('func _ready() -> void:');
  });

  it('removes a brand-new file that fails to parse', async () => {
    const outDir = project();
    const target = join(outDir, 'modules', 'x', 'src', 'fresh.gd');
    const result = await writeFile.run(
      { path: 'modules/x/src/fresh.gd', content: 'extends Node\nfunc broken(\n' },
      context(outDir, brokenGodot),
    );
    expect(result.ok).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(result.output).toContain('did not exist');
  });

  it('keeps the new content when the script parses', async () => {
    const outDir = project();
    const target = join(outDir, 'modules', 'x', 'src', 'good.gd');
    const result = await writeFile.run(
      { path: 'modules/x/src/good.gd', content: 'extends Node\n' },
      context(outDir, okGodot),
    );
    expect(result.ok).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('extends Node\n');
  });
});
