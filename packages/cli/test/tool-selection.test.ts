import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import { selectTools } from '../src/commands/develop.js';

/**
 * 工具按项目状态裁剪。
 *
 * `compose` 只认 `.gamedream/modules` + `.gamedream/templates`，目录缺失时它必然失败
 * （现场全项目 45 次调用、0% 成功），而且会把模型引去"直接改镜像源码"。
 */
describe('tool selection', () => {
  const project = () => join(makeTempDir('gamedream tools '), 'proj');

  it('hides compose while the kit mirror is missing', () => {
    const outDir = project();
    mkdirSync(outDir, { recursive: true });
    const names = selectTools(outDir, false).map((tool) => tool.name);
    expect(names).not.toContain('compose');
    // 其它工具照旧
    expect(names).toContain('write_file');
    expect(names).toContain('verify');
  });

  it('exposes compose once the mirror exists', () => {
    const outDir = project();
    mkdirSync(join(outDir, '.gamedream', 'modules'), { recursive: true });
    mkdirSync(join(outDir, '.gamedream', 'templates'), { recursive: true });
    expect(selectTools(outDir, false).map((tool) => tool.name)).toContain('compose');
  });


  it('hides compose when gamedream.yaml points at a template that is not in the mirror', () => {
    // 现场：gamedream.yaml 写 survivor-topdown，镜像里只有 survivor-demo。
    // 两个目录都在，compose 却必然 ENOENT——它仍然被递出去，模型失败一次后开始
    // 怀疑"我的改动会不会被覆盖"，接着去翻模板（第 9/15/19 步）。
    const outDir = project();
    mkdirSync(join(outDir, '.gamedream', 'modules'), { recursive: true });
    mkdirSync(join(outDir, '.gamedream', 'templates', 'survivor-demo'), { recursive: true });
    writeFileSync(
      join(outDir, '.gamedream', 'templates', 'survivor-demo', 'template.yaml'),
      'id: survivor-demo\n',
      'utf8',
    );
    writeFileSync(
      join(outDir, 'gamedream.yaml'),
      'genre:\n  template: survivor-topdown\n',
      'utf8',
    );
    expect(selectTools(outDir, false).map((tool) => tool.name)).not.toContain('compose');

    // 模板对上了才递
    writeFileSync(
      join(outDir, 'gamedream.yaml'),
      'genre:\n  template: survivor-demo\n',
      'utf8',
    );
    expect(selectTools(outDir, false).map((tool) => tool.name)).toContain('compose');
  });

  it('only exposes mcp when a server is connected', () => {
    const outDir = project();
    mkdirSync(outDir, { recursive: true });
    expect(selectTools(outDir, false).map((tool) => tool.name)).not.toContain('mcp');
    expect(selectTools(outDir, true).map((tool) => tool.name)).toContain('mcp');
  });
});
