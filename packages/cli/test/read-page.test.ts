import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import { TOOLS } from '../src/commands/develop.js';

/**
 * 大文件分页必须"说到哪读到哪"。
 *
 * 现场：一个 3482 行的 `survivor.gd`，模型要求一次读 2000 行，结果被上层的
 * 40k 字符截断（实际只到第 1022 行），而写着 "call again with offset=2001" 的
 * footer 正好被切掉。模型不知道读到哪，只能猜 offset（1020/1350/1550/2100…），
 * 同一个文件读了 15 次、30 步没有一次写入，被判成空转。
 */
function project(): string {
  const outDir = join(makeTempDir('gamedream read '), 'proj');
  mkdirSync(join(outDir, 'modules', 'x', 'src'), { recursive: true });
  return outDir;
}

describe('read_file pagination', () => {
  const read = TOOLS.find((tool) => tool.name === 'read_file')!;
  const context = (outDir: string) => ({ outDir, projectDir: outDir, skill: 'survivor-demo' }) as never;

  it('keeps the "continue from here" footer even when the page is huge', async () => {
    const outDir = project();
    // 3000 行 × 约 100 字符：远超 40k
    const body = Array.from({ length: 3000 }, (_, index) => `line ${index + 1} `.padEnd(100, 'x'));
    writeFileSync(join(outDir, 'modules', 'x', 'src', 'big.gd'), body.join('\n'), 'utf8');

    const result = await read.run({ path: 'modules/x/src/big.gd', limit: 2000 }, context(outDir));
    expect(result.ok).toBe(true);
    expect(result.output.length).toBeLessThan(40_000);

    const header = /^lines 1-(\d+) of 3000/.exec(result.output);
    expect(header).toBeTruthy();
    const returned = Number(header![1]);
    // 确实被预算挡住了，而不是假装读完 2000 行
    expect(returned).toBeGreaterThan(100);
    expect(returned).toBeLessThan(2000);

    // footer 必须还在，且指向"下一行"
    expect(result.output).toContain(`call read_file again with offset=${returned + 1}`);
    expect(result.output.trimEnd().endsWith(`offset=${returned + 1}`)).toBe(true);

    // 按 footer 继续，能无缝接上
    const next = await read.run(
      { path: 'modules/x/src/big.gd', offset: returned + 1, limit: 50 },
      context(outDir),
    );
    expect(next.output.startsWith(`lines ${returned + 1}-`)).toBe(true);
  });

  it('reports the real end on the last page', async () => {
    const outDir = project();
    writeFileSync(join(outDir, 'modules', 'x', 'src', 'small.gd'), 'a\nb\nc\n', 'utf8');
    const result = await read.run({ path: 'modules/x/src/small.gd' }, context(outDir));
    expect(result.output.startsWith('lines 1-4 of 4')).toBe(true);
    expect(result.output).not.toContain('more lines');
  });
});
