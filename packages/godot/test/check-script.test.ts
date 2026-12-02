import { describe, expect, it } from 'vitest';
import { checkScript } from '../src/check-script.js';
import type { CommandRunner } from '../src/runner.js';

const godot = { bin: 'godot', version: '4.4.1', major: 4, minor: 4 };

function runner(result: { exitCode: number; stdout?: string; stderr?: string }): {
  runner: CommandRunner;
  calls: Array<{ command: string; args: string[] }>;
} {
  const calls: Array<{ command: string; args: string[] }> = [];
  return {
    calls,
    runner: {
      async run(command, args) {
        calls.push({ command, args });
        return { exitCode: result.exitCode, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
      },
    },
  };
}

/**
 * 一个判据，三个调用方：agent 的 `check_script`、写入后的回滚、取消后的复查。
 * 参数或判据在这里分叉，就会出现"agent 说没问题、界面说坏了"。
 */
describe('checkScript', () => {
  it('runs Godot --check-only on the res:// form of the relative path', async () => {
    const fake = runner({ exitCode: 0, stdout: 'ok' });
    const result = await checkScript('F:/game', '.\\game\\hud.gd', godot, fake.runner);
    expect(result.ok).toBe(true);
    expect(fake.calls[0]?.args).toEqual([
      '--headless',
      '--path',
      'F:/game',
      '--check-only',
      '--script',
      'res://game/hud.gd',
    ]);
    expect(result.path).toBe('game/hud.gd');
  });

  it('strips a res:// prefix the model wrote by habit', async () => {
    const fake = runner({ exitCode: 0 });
    await checkScript('F:/game', 'res://game/hud.gd', godot, fake.runner);
    expect(fake.calls[0]?.args.at(-1)).toBe('res://game/hud.gd');
  });

  it('treats a parse error on stderr as a failure even when the exit code is 0', async () => {
    const fake = runner({ exitCode: 0, stderr: 'Parse Error: Expected end of statement' });
    const result = await checkScript('F:/game', 'game/hud.gd', godot, fake.runner);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('Parse Error');
  });
});
