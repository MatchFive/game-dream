import { mkdirSync } from 'node:fs';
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

  it('only exposes mcp when a server is connected', () => {
    const outDir = project();
    mkdirSync(outDir, { recursive: true });
    expect(selectTools(outDir, false).map((tool) => tool.name)).not.toContain('mcp');
    expect(selectTools(outDir, true).map((tool) => tool.name)).toContain('mcp');
  });
});
