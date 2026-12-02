import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 模板的结构契约：按系统分文件，且**谁的字段归谁管**。
 *
 * 起因：survivor.gd 从模板的 536 行长成了项目里的 3454 行——每一轮需求都往里堆，
 * 谁也没拦。后果是连锁的：读它要分页 15 次、改它要先定位、一次重构跨 1800 行。
 *
 * 注意这里**不限制行数**。一个系统会随玩法变深而自然变长（战斗系统几十种武器、
 * 场景脚本几十个交互点都很正常），用行数当判据只会逼人为了过测试去做无意义的拆分，
 * 反而破坏内聚。真正要拦的是「别的系统的代码挤进来」——那才是分解失效。
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const src = join(root, 'modules/system.survivor/src');

/**
 * 每个文件允许碰的 state 字段。
 *
 * 这不是「理想设计」，是**当前契约的快照**：新增字段时把它加进对应系统，
 * 并顺手确认一次「它真的属于这个系统吗」。加错地方，这里就是第一道拦截。
 */
const OWNERSHIP: Record<string, string[]> = {
  'spawn_system.gd': [
    'spawn_timer', 'spawn_index', 'boss_spawned', 'elapsed', 'elite_marker_printed', 'enemies',
  ],
  'enemy_system.gd': [
    'enemies', 'player_pos', 'player_hp', 'boss_phase', 'kills', 'coins', 'elite_kills', 'gems',
  ],
  'weapon_system.gd': [
    'weapons', 'projectiles', 'pulses', 'enemies', 'player_pos', 'weapon_damage',
  ],
  'loot_system.gd': ['gems', 'player_pos'],
  'growth_system.gd': [
    'xp', 'next_xp', 'player_level', 'choices', 'choosing', 'autoplay',
    'level_marker_printed', 'upgrade_marker_printed', 'weapon_evolved', 'weapon_damage',
    'weapons', 'player_hp', 'player_max_hp',
  ],
  'hud_system.gd': [
    'hud', 'choice_label', 'elapsed', 'player_hp', 'player_max_hp', 'player_level',
    'xp', 'next_xp', 'kills', 'coins', 'weapon_evolved', 'weapons',
  ],
  'survivor.gd': [
    'player_pos', 'player_hp', 'player_max_hp', 'weapon_damage', 'elapsed', 'coins',
    'meta', 'autoplay', 'choosing', 'finished', 'xp', 'next_xp', 'hud', 'choice_label',
  ],
};

/** 从源码里抽出它碰过的 state 字段（`state.xxx` / `state.xxx` 链式只取第一段） */
function touchedFields(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\bstate\.([a-z_][a-z0-9_]*)/g)) {
    // preload 路径里会出现 run_state.gd，别把它当成字段名
    if (match[1] !== 'gd') found.add(match[1]);
  }
  return [...found].sort();
}

const files = [
  'survivor.gd',
  ...readdirSync(join(src, 'systems')).filter((name) => name.endsWith('.gd')).map((name) => `systems/${name}`),
];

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
    expect(readFileSync(join(src, 'run_state.gd'), 'utf8')).toContain('var player_hp');
  });

  it('keeps each system inside its own slice of the state', () => {
    for (const file of files) {
      const name = file.split('/').pop() ?? file;
      const allowed = new Set(OWNERSHIP[name] ?? []);
      const stray = touchedFields(readFileSync(join(src, file), 'utf8'))
        .filter((field) => !allowed.has(field));
      // 越界字段 = 别的系统的逻辑挤进来了
      expect(stray, `${name} 碰了不属于它的字段: ${stray.join(', ')}`).toEqual([]);
    }
  });

  it('keeps the orchestrator free of gameplay rules', () => {
    const text = readFileSync(join(src, 'survivor.gd'), 'utf8');
    // 编排器只装配与委托：掉落、经验、Boss 阶段这些规则细节不该出现在这里
    expect(text).not.toContain('gems.append');
    expect(text).not.toContain('next_xp =');
    expect(text).not.toContain('GAMEDREAM_BOSS_PHASE');
    // 但它必须真的把各系统接上
    for (const call of [
      'SpawnSystem.tick', 'WeaponSystem.tick', 'LootSystem.tick',
      'EnemySystem.tick', 'HudSystem.tick',
    ]) {
      expect(text, call).toContain(call);
    }
  });

  it('declares the split in the module docs so the agent knows where things live', () => {
    // api.md 是 agent 了解模块的入口：结构变了这里要跟着说
    const api = readFileSync(join(root, 'modules/system.survivor/api.md'), 'utf8');
    expect(api).toMatch(/systems\//);
  });
});
