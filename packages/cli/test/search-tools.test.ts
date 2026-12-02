import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import { TOOLS } from '../src/commands/develop.js';

/**
 * 先定位、再精读。
 *
 * 现场：`survivor.gd` 3482 行、150 个函数，而工具集里只有 read_file（全量分页）。
 * 模型为了找一个函数，从第 1 行翻到第 3100 行，30 步没写一行代码。
 * 检索工具存在的意义就是让"找到"和"读懂"分开。
 */
function project(): string {
  const outDir = join(makeTempDir('gamedream search '), 'proj');
  mkdirSync(join(outDir, 'modules', 'x', 'src'), { recursive: true });
  const lines = ['extends Node2D', ''];
  for (let index = 0; index < 120; index += 1) {
    lines.push(`func helper_${index}() -> void:`, `\tprint("noise ${index}")`, '');
  }
  lines.push('func _apply_scene_theme(instant: bool = false) -> void:', '\tprint("GAMEDREAM_THEME")', '');
  lines.push('signal scene_changed(index: int)');
  writeFileSync(join(outDir, 'modules', 'x', 'src', 'big.gd'), lines.join('\n'), 'utf8');
  writeFileSync(join(outDir, 'notes.md'), '# notes\nGAMEDREAM_THEME lives in big.gd\n', 'utf8');
  return outDir;
}

const context = (outDir: string) => ({ outDir, projectDir: outDir, skill: 'survivor-demo' }) as never;

describe('grep', () => {
  const grep = TOOLS.find((tool) => tool.name === 'grep')!;

  it('finds a symbol with its line number and stays small', async () => {
    const outDir = project();
    const result = await grep.run({ pattern: '_apply_scene_theme' }, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/modules\/x\/src\/big\.gd:\d+: func _apply_scene_theme/);
    // 定位的代价要远小于把整个文件读一遍
    expect(result.output.length).toBeLessThan(4000);
  });

  it('filters by glob and reports when nothing matches', async () => {
    const outDir = project();
    const onlyDocs = await grep.run({ pattern: 'GAMEDREAM_THEME', glob: '*.md' }, context(outDir));
    expect(onlyDocs.output).toContain('notes.md');
    // 注意 notes.md 正文里就写着 big.gd，所以按路径断言而不是按文件名
    expect(onlyDocs.output).not.toContain('modules/x/src/big.gd');

    const missing = await grep.run({ pattern: 'NOT_A_REAL_SYMBOL' }, context(outDir));
    expect(missing.ok).toBe(true);
    expect(missing.output).toContain('no match');
    // 空结果要给下一步，不然模型会继续猜
    expect(missing.output).toContain('shorter pattern');
  });

  it('treats a broken regex as literal text instead of failing', async () => {
    const outDir = project();
    const result = await grep.run({ pattern: 'func helper_1(' }, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('big.gd');
  });

  it('skips build output and toolchain state', async () => {
    const outDir = project();
    mkdirSync(join(outDir, '.gamedream', 'modules'), { recursive: true });
    writeFileSync(join(outDir, '.gamedream', 'modules', 'mirror.gd'), 'func _apply_scene_theme():\n', 'utf8');
    const result = await grep.run({ pattern: '_apply_scene_theme' }, context(outDir));
    expect(result.output).not.toContain('.gamedream');
  });
});

describe('outline', () => {
  const outline = TOOLS.find((tool) => tool.name === 'outline')!;

  it('lists functions with line numbers without dumping the body', async () => {
    const outDir = project();
    const result = await outline.run({ path: 'modules/x/src/big.gd' }, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('lines, 12');
    expect(result.output).toMatch(/func helper_0\(\) -> void:/);
    expect(result.output).toContain('func _apply_scene_theme');
    // 结构 ≠ 正文：不能把 print 的实现也带出来
    expect(result.output).not.toContain('print("noise 5")');
    expect(result.output).toContain('vars:true');
  });

  it('includes consts only when asked', async () => {
    const outDir = project();
    const withVars = await outline.run({ path: 'modules/x/src/big.gd', vars: true }, context(outDir));
    expect(withVars.output).toContain('signal scene_changed');
  });
});

describe('glob', () => {
  const glob = TOOLS.find((tool) => tool.name === 'glob')!;

  it('matches nested paths and reports what it found', async () => {
    const outDir = project();
    const result = await glob.run({ pattern: '**/*.gd' }, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output).toContain('modules/x/src/big.gd');
    expect(result.output).toContain('1 file(s)');
  });

  it('respects depth: * stays inside one level', async () => {
    const outDir = project();
    const oneLevel = await glob.run({ pattern: 'modules/*/src/*.gd' }, context(outDir));
    expect(oneLevel.output).toContain('modules/x/src/big.gd');

    const wrongDepth = await glob.run({ pattern: '*.gd' }, context(outDir));
    expect(wrongDepth.output).toContain('no file matches');
  });

  it('puts the most recently written file first', async () => {
    const outDir = project();
    // 后写的文件 mtime 更大，应该排在前面（上一轮刚改过的文件往往就是这一轮要接着改的）
    writeFileSync(join(outDir, 'modules', 'x', 'src', 'newer.gd'), 'extends Node\n', 'utf8');
    const result = await glob.run({ pattern: 'modules/**/*.gd', limit: 2 }, context(outDir));
    const first = result.output.split('\n')[0];
    expect(first).toContain('newer.gd');
  });

  it('skips toolchain state and suggests a broader pattern when empty', async () => {
    const outDir = project();
    expect((await glob.run({ pattern: '**/*.gd' }, context(outDir))).output).not.toContain('.gamedream');
    const empty = await glob.run({ pattern: '**/*.unity' }, context(outDir));
    expect(empty.output).toContain('broader pattern');
  });
});
