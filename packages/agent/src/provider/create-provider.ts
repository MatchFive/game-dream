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
  const timeout = Number(env.GAMEDREAM_TIMEOUT_MS ?? 120_000);
  return new OpenAICompatibleProvider({
    apiKey: env.OPENAI_API_KEY,
    baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    model: env.GAMEDREAM_MODEL ?? 'gpt-4o-mini',
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 120_000,
    // 推理模型的思考也吃这个预算：一次大改动（百来行 GDScript）在 4096 会被截断成空回复。
    // 默认 8192，可用 GAMEDREAM_MAX_OUTPUT_TOKENS 调。
    maxOutputTokens: Number(env.GAMEDREAM_MAX_OUTPUT_TOKENS ?? 8192) || 8192,
    fetchImpl: options.fetchImpl,
  });
}
