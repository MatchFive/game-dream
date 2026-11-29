import type { ModelProvider } from '../types.js';
import { AgentError } from '../errors.js';
import { FakeProvider } from './fake-provider.js';
import { OpenAICompatibleProvider } from './openai-provider.js';

export type ProviderKind = 'auto' | 'fake' | 'openai';

export function createProvider(options: {
  kind: ProviderKind;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): ModelProvider {
  const env = options.env ?? process.env;
  if (options.kind === 'fake') return new FakeProvider();
  if (options.kind === 'auto' && !env.OPENAI_API_KEY) return new FakeProvider();
  if (!env.OPENAI_API_KEY) {
    throw new AgentError(
      'MISSING_API_KEY',
      'OPENAI_API_KEY is required for --provider openai',
    );
  }
  // 单次请求的超时。预算放到 32k 之后，一次"边思考边写百来行"很容易超过两分钟，
  // 120s 会在正文还没吐出来时就把连接掐掉（表现为 aborted due to timeout，看起来像空回复）。
  const timeout = Number(env.GAMEDREAM_TIMEOUT_MS ?? 600_000);
  return new OpenAICompatibleProvider({
    apiKey: env.OPENAI_API_KEY,
    baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    model: env.GAMEDREAM_MODEL ?? 'gpt-4o-mini',
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 600_000,
    // 推理模型把"思考"也算在输出预算里：8192 时天劫那种百来行的改动会把预算烧完、
    // 正文和 tool_calls 都吐不出来（实测 completion=16384 也是空的）。
    // 用的是 token plan，不必抠这个数：默认 32768，可用 GAMEDREAM_MAX_OUTPUT_TOKENS 调。
    maxOutputTokens: Number(env.GAMEDREAM_MAX_OUTPUT_TOKENS ?? 32768) || 32768,
    fetchImpl: options.fetchImpl,
  });
}
