/**
 * 工具分类的唯一出处。
 *
 * 为什么要单独一个文件：同一件事——"哪些工具算改了东西"——曾经在三个地方各写了一份
 * （循环的空转计数、压缩工作日志、执行分析报告）。它们不同步时不会报错，只会悄悄算错：
 * 循环认为"这步改了文件"，报告却认为"什么也没改"，于是诊断结论和实际行为对不上。
 * 现在只留一份定义，三处引用。
 */

/**
 * 哪些工具算"改了东西"。
 *
 * 口径：能改变工程内容、且值得让循环认为"有进展"的工具。
 * - `todo_write` 不在内：它只是记录计划，不是进展（曾经靠它把空转计数刷回 0）。
 * - `verify` / `run_game` 不在内：它们只观察。
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'patch',
  'apply_patch',
  'delete_file',
  'scaffold',
  'compose',
  'import_art',
  'generate_art',
]);

/**
 * 工具链镜像目录前缀。
 *
 * `.gamedream/` 下的 `modules/` 与 `templates/` 是 skill kit 的镜像：写进去不生效
 * （compose 会覆盖，游戏也不读）。判定要"前缀 + 子目录"，不能只看 `.gamedream/`，
 * 因为那里还存着 `art-index.json`、`plan.json`、`session.json` 这类合法的可写状态。
 */
export const MIRROR_PREFIX = '.gamedream/';

const MIRROR_DIRS = ['modules', 'templates'] as const;

/** 这个路径是不是工具链镜像（规范化后再判，Windows 反斜杠也认） */
export function isMirrorPath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized.startsWith(MIRROR_PREFIX)) return false;
  const rest = normalized.slice(MIRROR_PREFIX.length);
  return MIRROR_DIRS.some((dir) => rest === dir || rest.startsWith(`${dir}/`));
}
