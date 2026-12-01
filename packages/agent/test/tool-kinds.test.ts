import { describe, expect, it } from 'vitest';
import { WRITE_TOOLS, isMirrorPath } from '../src/harness/tool-kinds.js';

/**
 * 工具分类只留一份定义。
 *
 * 曾经循环、压缩工作日志、执行分析各写一份"哪些工具算改了东西"，不同步时不报错、
 * 只让报告和实际行为对不上。这些断言钉住口径本身，三处引用同一个常量。
 */
describe('tool kinds', () => {
  it('counts only tools that change project content as writes', () => {
    for (const tool of ['write_file', 'edit_file', 'patch', 'delete_file', 'scaffold', 'compose']) {
      expect(WRITE_TOOLS.has(tool)).toBe(true);
    }
    // 只观察的工具不是进展：verify 通过不代表改了什么
    for (const tool of ['verify', 'run_game', 'read_file', 'list_files', 'todo_write']) {
      expect(WRITE_TOOLS.has(tool)).toBe(false);
    }
  });

  it('treats the kit mirror as read-only but leaves other .gamedream state writable', () => {
    expect(isMirrorPath('.gamedream/modules')).toBe(true);
    expect(isMirrorPath('.gamedream/modules/system.survivor/src/a.gd')).toBe(true);
    expect(isMirrorPath('.gamedream/templates/survivor/template.yaml')).toBe(true);
    // Windows 路径分隔符
    expect(isMirrorPath('.gamedream\\modules\\x\\a.gd')).toBe(true);
    // 这些是合法的可写状态，不是镜像
    expect(isMirrorPath('.gamedream/art-index.json')).toBe(false);
    expect(isMirrorPath('.gamedream/plan.json')).toBe(false);
    expect(isMirrorPath('.gamedream/arena-scene-notes.md')).toBe(false);
    expect(isMirrorPath('modules/system.survivor/src/a.gd')).toBe(false);
    expect(isMirrorPath('game/player.gd')).toBe(false);
    // 前缀相似但不是
    expect(isMirrorPath('.gamedream/moduless/x')).toBe(false);
  });
});
