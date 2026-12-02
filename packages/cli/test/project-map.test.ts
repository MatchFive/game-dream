import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@gamedream/testing';
import { projectMap } from '../src/commands/develop.js';

/**
 * 工程地图要"指路"，不是"列文件"。
 *
 * 原实现按字母序取前 120 个条目：`assets/` 一展开就吃满预算，`modules/` 与
 * `game/scenes/` 根本进不去，于是首次改动平均落在第 27 步。
 */
function project(): string {
  const dir = join(makeTempDir('gamedream map '), 'proj');
  // 先放一堆资产：旧实现会被它们吃满 120 行
  for (let index = 0; index < 60; index += 1) {
    mkdirSync(join(dir, 'assets', `pack-${index}`), { recursive: true });
    writeFileSync(join(dir, 'assets', `pack-${index}`, `tile-${index}.png`), 'png', 'utf8');
  }
  mkdirSync(join(dir, 'modules', 'system.survivor', 'src'), { recursive: true });
  writeFileSync(join(dir, 'modules', 'system.survivor', 'module.yaml'), 'id: system.survivor\n', 'utf8');
  for (const name of ['arena_a.gd', 'arena_b.gd', 'survivor.gd', 'map_select.gd']) {
    writeFileSync(join(dir, 'modules', 'system.survivor', 'src', name), 'extends Node\n', 'utf8');
  }
  mkdirSync(join(dir, 'game', '_generated'), { recursive: true });
  writeFileSync(join(dir, 'game', '_generated', 'main.gd'), 'extends Node\n', 'utf8');
  for (const scene of ['arena-leichi', 'riverside-town']) {
    mkdirSync(join(dir, 'game', 'scenes', scene), { recursive: true });
    writeFileSync(join(dir, 'game', 'scenes', scene, 'scene.tscn'), '', 'utf8');
  }
  writeFileSync(join(dir, 'gamedream.yaml'), 'name: demo\n', 'utf8');
  return dir;
}

describe('project map', () => {
  it('points at module sources and existing scenes without listing assets', () => {
    const map = projectMap(project());
    const lines = map.split('\n');
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(map).toContain('modules/system.survivor/src');
    expect(map).toContain('survivor.gd (start)');
    expect(map).toContain('arena-leichi');
    expect(map).toContain('gamedream.yaml');
    // 资产不该出现在地图里：它只会挤掉"该改哪个文件"
    expect(map).not.toContain('.png');
  });

  it('survives an empty project', () => {
    const dir = join(makeTempDir('gamedream map empty '), 'proj');
    mkdirSync(dir, { recursive: true });
    const map = projectMap(dir);
    expect(map).toContain('Top level');
  });
});

/**
 * 按系统拆过的模块，地图要直接说「哪个文件管什么」。
 *
 * 现场：agent 每轮都要从零认识项目，改一个 HUD 功能得先翻主文件确认该动哪。
 * 地图里写清职责，它第一步就能定位到 systems/ 下那一个文件，不用翻主文件。
 */
describe('project map with systems', () => {
  it('lists each system with its one-line responsibility', () => {
    const dir = join(makeTempDir('gamedream map systems '), 'proj');
    const systems = join(dir, 'modules', 'system.demo', 'src', 'systems');
    mkdirSync(systems, { recursive: true });
    writeFileSync(join(dir, 'modules', 'system.demo', 'src', 'game.gd'), 'extends Node2D\n', 'utf8');
    writeFileSync(
      join(systems, 'hud_system.gd'),
      'extends RefCounted\n## HUD：状态栏刷新与升级面板。\n\nstatic func tick(_state) -> void:/n/tpass/n',
      'utf8',
    );
    writeFileSync(
      join(systems, 'spawn_system.gd'),
      'extends RefCounted\n## 刷怪：出场节奏与敌人类型。\n\nstatic func tick(_state) -> void:/n/tpass/n',
      'utf8',
    );

    const map = projectMap(dir);
    expect(map).toContain('game.gd (orchestrator)');
    expect(map).toContain('one job per file');
    // 职责来自文件里第一个 `##` 注释
    expect(map).toContain('hud_system.gd — HUD：状态栏刷新与升级面板。');
    expect(map).toContain('spawn_system.gd — 刷怪：出场节奏与敌人类型。');
  });

  it('falls back to the flat listing when there is no systems directory', () => {
    const dir = join(makeTempDir('gamedream map flat '), 'proj');
    const src = join(dir, 'modules', 'system.demo', 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'game.gd'), 'extends Node2D\n', 'utf8');
    const map = projectMap(dir);
    expect(map).toContain('game.gd (start)');
    expect(map).not.toContain('orchestrator');
  });
});
