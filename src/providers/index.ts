import type { ProviderConfig } from '../types.js';
import { resolveProviderConfig } from '../presets.js';
import { AgyCliProvider } from './agy-cli.js';
import { AnthropicProvider } from './anthropic.js';
import { KiroCliProvider } from './kiro-cli.js';
import { MockProvider, type MockHandler } from './mock.js';
import { OpenAICompatProvider } from './openai-compat.js';
import type { LLMProvider } from './types.js';

export function createProvider(
  input?: string | ProviderConfig,
  options?: {
    overrides?: Partial<ProviderConfig>;
    fetchImpl?: typeof fetch;
    mockHandlers?: MockHandler;
  },
): LLMProvider {
  const config = resolveProviderConfig(input, options?.overrides);
  switch (config.kind) {
    case 'anthropic':
      return new AnthropicProvider(config, options?.fetchImpl);
    case 'openai-compat':
      return new OpenAICompatProvider(config, options?.fetchImpl);
    case 'agy-cli':
      return new AgyCliProvider(config);
    case 'kiro-cli':
      return new KiroCliProvider(config);
    case 'mock':
      return new MockProvider(config, options?.mockHandlers);
  }
}

export { AgyCliProvider } from './agy-cli.js';
export { AnthropicProvider } from './anthropic.js';
export { KiroCliProvider } from './kiro-cli.js';
export { OpenAICompatProvider, clearOpenAICapabilityCache } from './openai-compat.js';
export { MockProvider, type MockHandler } from './mock.js';
export type {
  LLMProvider,
  SingleTokenLogprobRequest,
  SingleTokenLogprobResult,
  StructuredJsonRequest,
  StructuredJsonResult,
  TopTokenLogprob,
} from './types.js';
export {
  mergeUsage,
  estimateCostUsd,
  normalizeImageData,
  extractJsonObject,
  stripAnsi,
} from './types.js';
