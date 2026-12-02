import type { CommandRunner } from './runner.js';
import { runCommand } from './runner.js';
import type { GodotInstallation } from './types.js';

export interface ScriptCheck {
  /** 项目相对路径（`res://` 已剥掉） */
  path: string;
  ok: boolean;
  output: string;
}

/** Godot 把解析错误写在 stderr 里，退出码不一定是非零 */
const PARSE_ERROR = /parse error|script error|failed to load script/i;

/**
 * 语法检查单个 GDScript。
 *
 * agent 的 `check_script` 工具、写入后的回滚、以及 Studio 取消后的"项目是不是被改坏了"
 * 都走这里——三处各写一套参数，等于三套判据（曾经 `res://` 前缀没剥导致整轮空转）。
 */
export async function checkScript(
  projectDir: string,
  relative: string,
  godot: GodotInstallation,
  runner: CommandRunner = runCommand,
): Promise<ScriptCheck> {
  const path = relative.replaceAll('\\', '/').replace(/^res:\/\//, '').replace(/^\.\//, '');
  const result = await runner.run(
    godot.bin,
    ['--headless', '--path', projectDir, '--check-only', '--script', `res://${path}`],
    { timeoutMs: 60_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`.trim();
  const failed = result.exitCode !== 0 || PARSE_ERROR.test(output);
  return { path, ok: !failed, output: output || `exit ${result.exitCode}` };
}
