import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { hashDirectory, type GameManifest, type Lockfile } from '@gamedream/core';

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

export interface IntegrityReport {
  /** 结构性问题：缺模块、缺被管理的文件、路径越界 —— 这些必须失败 */
  problems: string[];
  /** 和 compose 时期不一致的副本：游戏目录是"自己的副本"，改过是正常的，只记录 */
  edited: string[];
}

/**
 * 完整性检查。
 *
 * 关键取舍：`<project>/modules/**` 与 `game/**` 是**这款游戏自己的副本**，
 * scaffold 时从预设 kit 复制进来。项目 agent 在游戏里加玩法就该改这些副本，
 * 而不是去改仓库里的 kit（`skills/…/kit`、`templates/…`）——那是通用系统源码，
 * 只有用户明确要求"优化通用系统"时才动。
 *
 * 所以这里只判"结构性损坏"：模块目录没了、被管理的文件丢了、路径跑出项目。
 * 内容被改过只进 `edited`，由 G1 报一句 "locally modified"，不判失败。
 */
export function verifyProjectIntegrity(
  projectDir: string,
  lockfile: Lockfile,
  manifest: GameManifest,
): IntegrityReport {
  const problems: string[] = [];
  const edited: string[] = [];
  const root = resolve(projectDir);
  const modulesRoot = resolve(root, 'modules');

  for (const module of lockfile.modules) {
    const directory = resolve(modulesRoot, module.id);
    if (!isInside(modulesRoot, directory) || directory === modulesRoot) {
      problems.push(`unsafe module id: ${module.id}`);
      continue;
    }
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      problems.push(`missing module directory: modules/${module.id}`);
      continue;
    }
    try {
      if (hashDirectory(directory) !== module.hash) {
        edited.push(`modules/${module.id}`);
      }
    } catch (error) {
      problems.push(`cannot hash modules/${module.id}: ${(error as Error).message}`);
    }
  }

  const hashedFiles = Object.entries(manifest.hashes);
  if (hashedFiles.length === 0) {
    problems.push('game/game.manifest.json has no managed file hashes');
  }
  for (const [relativePath, expected] of hashedFiles) {
    const file = resolve(root, relativePath);
    if (!isInside(root, file)) {
      problems.push(`unsafe hashed path: ${relativePath}`);
      continue;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      problems.push(`missing hashed file: ${relativePath}`);
      continue;
    }
    const actual = `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
    if (actual !== expected) edited.push(relativePath);
  }

  return { problems, edited };
}
