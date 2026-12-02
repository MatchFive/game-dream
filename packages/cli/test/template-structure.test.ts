import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 模板必须按系统分文件。
 *
 * 起因：survivor.gd 从模板的 536 行长成了项目里的 3454 行——每一轮需求都往里堆，
 * 谁也没拦。后果是连锁的：读它要分页 15 次、改它要先定位、一次重构要跨 1800 行。
 *
 * 所以「按系统拆分」不是一次性的重构任务，而是模板要具备的结构：
 * 新项目天生分成 6 个系统 + 1 个状态容器，编排器只负责装配。
 * 这个测试就是防止有人把它改回单文件。
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const src = join(root, 'modules/system.survivor/src');

/** 单文件行数上限：超过就说明又在往一个文件里堆 */
const MAX_LINES = 200;

const countLines = (path: string): number => readFileSync(path, 'utf8').split('\n').length;

describe('survivor module structure', () => {
  it('splits the run into one file per system', () => {
    const systems = readdirSync(join(src, 'systems')).filter((name) => name.endsWith('.gd')).sort();
    expect(systems).toEqual([
      'enemy_system.gd',
      'growth_system.gd',
      'hud_system.gd',
      'loot_system.gd',
      'spawn_system.gd',
      'weapon_system.gd',
    ]);
    // 状态单独一个文件，不散在系统里
    expect(countLines(join(src, 'run_state.gd'))).toBeGreaterThan(10);
  });

  it('keeps every file small enough to read in one go', () => {
    const files = [
      join(src, 'survivor.gd'),
      join(src, 'run_state.gd'),
      ...readdirSync(join(src, 'systems')).map((name) => join(src, 'systems', name)),
    ];
    for (const file of files) {
      const lines = countLines(file);
      expect(lines, `${file} is ${lines} lines`).toBeLessThanOrEqual(MAX_LINES);
    }
  });

  it('keeps the orchestrator free of gameplay rules', () => {
    const text = readFileSync(join(src, 'survivor.gd'), 'utf8');
    // 编排器只装配与委托：不该出现掉落、经验、Boss 阶段这些规则细节
    expect(text).not.toContain('gems.append');
    expect(text).not.toContain('next_xp =');
    expect(text).not.toContain('GAMEDREAM_BOSS_PHASE');
    // 但它必须真的把各系统接上
    for (const call of ['SpawnSystem.tick', 'WeaponSystem.tick', 'LootSystem.tick', 'EnemySystem.tick', 'HudSystem.tick']) {
      expect(text, call).toContain(call);
    }
  });

  it('declares the split in the module docs so the agent knows where things live', () => {
    // api.md 是 agent 了解模块的入口：结构变了这里要跟着说
    const api = readFileSync(join(root, 'modules/system.survivor/api.md'), 'utf8');
    expect(api).toMatch(/systems\//);
  });
});
