import { loadStudioSettings, studioEnv } from '@gamedream/studio';

/**
 * 从项目/工作区自己的 `settings.json` 里取模型配置，只取模型相关键。
 *
 * 之前只有 `dream request` 会读它：同一条产品路径在 Studio 里用真模型、在命令行里
 * 悄悄掉到 FakeProvider（`--provider auto` 没 key 就 fake，还一声不响），
 * 表现是"场景搭了三轮全是 invalid spec"——看起来像模型不听话，其实是根本没调模型。
 * 所以所有"要模型但没显式指定 --provider"的命令都走这里。
 *
 * 顺序由调用方给：离项目越近的配置越优先。
 */
export function modelEnv(...dirs: Array<string | undefined>): NodeJS.ProcessEnv {
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const settings = loadStudioSettings(dir);
      if (settings.model.apiKey) return studioEnv(settings);
    } catch {
      // 读不到就试下一个
    }
  }
  return {};
}

/**
 * 决定本次运行到底用不用真模型：'auto' 且没有任何密钥时，调用方应当明确告警，
 * 而不是让 FakeProvider 的剧本冒充一次构建。
 */
export function providerWillBeFake(kind: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const resolved = kind ?? 'auto';
  return resolved === 'fake' || (resolved === 'auto' && !env.OPENAI_API_KEY);
}
