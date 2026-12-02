import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));

/**
 * 把一个模块 src 目录下所有 .gd 拼成一份文本。
 *
 * 契约关心的是「这些标记有没有实现」，不是「在哪个文件里」——模块按系统拆成
 * systems/*.gd 之后，绑死单文件名的断言会失败，但它失败的理由不成立。
 */
function readModuleScripts(dir: string): string {
  const parts: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) parts.push(readModuleScripts(path));
    else if (entry.name.endsWith('.gd')) parts.push(readFileSync(path, 'utf8'));
  }
  return parts.join('\n');
}
const contract = JSON.parse(
  readFileSync(join(root, 'fixtures/contracts/engine-gameplay.json'), 'utf8'),
) as {
  survivor: { markers: string[]; engines: Record<string, string[]> };
  roguelike: {
    rooms: Array<{ id: string; name: string }>;
    events: string[];
    relics: string[];
    markers: string[];
    engines: Record<string, string[]>;
  };
};

const files: Record<string, string> = {
  webSurvivor: readFileSync(join(root, 'templates/web-survivor/game.js'), 'utf8'),
  webSurvivorRun: readFileSync(join(root, 'templates/web-survivor/sim-run.mjs'), 'utf8'),
  webRoguelike: readFileSync(join(root, 'templates/web-roguelike/rooms.mjs'), 'utf8'),
  webRoguelikeRun: readFileSync(join(root, 'templates/web-roguelike/sim-run.mjs'), 'utf8'),
  godotSurvivor: readModuleScripts(join(root, 'modules/system.survivor/src')),
  godotRoguelike: readFileSync(join(root, 'modules/system.roguelike/src/dungeon.gd'), 'utf8'),
  unitySurvivor: readFileSync(
    join(root, 'templates/unity-survivor/Assets/Editor/EditorVerifier.cs'),
    'utf8',
  ),
  unitySurvivorRuntime: readFileSync(
    join(root, 'templates/unity-survivor/Assets/Scripts/GameBootstrap.cs'),
    'utf8',
  ),
  unityRoguelike: readFileSync(
    join(root, 'templates/unity-roguelike/Assets/Editor/EditorVerifier.cs'),
    'utf8',
  ),
  unityRoguelikeSim: readFileSync(
    join(root, 'templates/unity-roguelike/Assets/Scripts/GenreSim.cs'),
    'utf8',
  ),
  unityRoguelikeRuntime: readFileSync(
    join(root, 'templates/unity-roguelike/Assets/Scripts/GameBootstrap.cs'),
    'utf8',
  ),
};

describe('cross-engine gameplay contract', () => {
  it('keeps the common survivor and roguelike markers', () => {
    for (const marker of contract.survivor.markers) {
      expect(files.webSurvivorRun + files.webSurvivor).toContain(marker);
      expect(files.godotSurvivor).toContain(marker);
      expect(files.unitySurvivor + files.unitySurvivorRuntime).toContain(marker);
    }
    for (const marker of contract.roguelike.markers) {
      expect(files.webRoguelikeRun).toContain(marker);
      expect(files.godotRoguelike).toContain(marker);
      expect(files.unityRoguelike + files.unityRoguelikeRuntime).toContain(marker);
    }
    for (const engines of [
      contract.survivor.engines,
      contract.roguelike.engines,
    ]) {
      for (const markers of Object.values(engines)) {
        expect(markers.length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the roguelike room, event, and relic names aligned', () => {
    for (const room of contract.roguelike.rooms) {
      expect(files.webRoguelike).toContain(`id: '${room.id}'`);
      expect(files.webRoguelike).toContain(`name: '${room.name}'`);
      expect(files.godotRoguelike).toContain(room.name);
      expect(files.unityRoguelikeSim).toContain(room.name);
    }
    for (const event of contract.roguelike.events) {
      expect(files.webRoguelike).toContain(event);
      expect(files.godotRoguelike).toContain(event);
      expect(files.unityRoguelikeSim).toContain(event);
    }
    for (const relic of contract.roguelike.relics) {
      expect(files.webRoguelike).toContain(relic);
      expect(files.godotRoguelike).toContain(relic);
      expect(files.unityRoguelikeSim).toContain(relic);
    }
  });
});
