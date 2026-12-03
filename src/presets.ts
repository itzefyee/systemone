import { spawnSync } from 'node:child_process';
import type { ModelPresetName, ProviderConfig } from './types.js';

const cliPresenceCache = new Map<string, boolean>();

function isCliInstalled(bin: string): boolean {
  const cached = cliPresenceCache.get(bin);
  if (cached !== undefined) return cached;
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checker, [bin], { stdio: 'ignore', windowsHide: true });
  const found = res.status === 0;
  cliPresenceCache.set(bin, found);
  return found;
}

export interface PresetMetadata {
  id: ModelPresetName;
  tier: 'ilmu-api' | 'subscription-cli' | 'direct-api' | 'offline';
  description: string;
  config: () => ProviderConfig;
}

const ILMU_BASE_URL = () =>
  (process.env.ILMU_BASE_URL ?? 'https://api.ilmu.ai/v1').replace(/\/+$/, '');
const ILMU_KEY = () => process.env.ILMU_API_KEY;

/**
 * Built-in presets for fast, cheap System One (Snap + Sift) workloads:
 *
 * 1. ILMU Sovereign AI API (https://api.ilmu.ai/v1, ILMU_API_KEY):
 *    - `ilmu-glm-flash`: ilmu-glm-5.3-flash (RM 0.55 / RM 0.10 cached / RM 1.85 per 1M; 1M context;
 *      reasoning_effort="low" - NOTE: thinking is always on so never cap max_tokens=1)
 *    - `ilmu-mini`: ilmu-mini-v3.3 (fast high-volume classification with reasoning_effort="none")
 *    - `ilmu-glm`: ilmu-glm-5.3 (1M context coding model)
 *
 * 2. Local Subscription CLIs (zero extra API billing):
 *    - `agy-hydrogen`: Antigravity CLI persistent warm worker on gemini-4-hydrogen-low
 *    - `agy-carbon`: Antigravity CLI persistent warm worker on gemini-4-carbon-low
 *    - `agy-neon`: Antigravity CLI persistent warm worker on gemini-4-neon-low
 *    - `agy-sonnet`: Antigravity CLI persistent warm worker on claude-sonnet-5-5-low
 *    - `kiro-haiku`: Kiro CLI on claude-haiku-5.5 (0.06x credits)
 *    - `kiro-qwen`: Kiro CLI on qwen3-coder-next (0.05x credits)
 *    - `kiro-luna`: Kiro CLI on gpt-5.6-luna (0.60x credits)
 *    - `kiro-glm`: Kiro CLI on glm-5 (0.50x credits)
 *
 * 3. Direct Cloud APIs:
 *    - `luna` / `luna-5.6`: OpenAI GPT-6 Luna / GPT-5.6 Luna (reasoning_effort="none" + 1-token logprobs)
 *    - `haiku`: Anthropic Claude Haiku 5.5 (ephemeral prompt caching + forced tool_use)
 *
 * 4. Offline:
 *    - `mock`: Deterministic offline provider for tests & instant local previews
 */
export const MODEL_PRESETS: Record<ModelPresetName, PresetMetadata> = {
  'ilmu-glm-flash': {
    id: 'ilmu-glm-flash',
    tier: 'ilmu-api',
    description:
      'ILMU API ilmu-glm-5.3-flash (RM 0.55 in / RM 0.10 cached / RM 1.85 out per 1M, 1M context, reasoning_effort=low)',
    config: () => ({
      kind: 'openai-compat',
      model: process.env.ILMU_GLM_FLASH_MODEL ?? 'ilmu-glm-5.3-flash',
      baseUrl: ILMU_BASE_URL(),
      apiKey: ILMU_KEY(),
      // Per docs.ilmu.ai: thinking is always on for ilmu-glm-5.3-flash and counts in completion_tokens,
      // so batched structured mode is faster & safer than max_tokens=1 logprobs.
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      reasoningEffort: 'low',
      // Approximate USD equivalents of RM 0.55 / RM 0.10 / RM 1.85 per 1M
      inputCostPerMillion: 0.125,
      cachedInputCostPerMillion: 0.023,
      outputCostPerMillion: 0.42,
      calibrationTemperature: 1.0,
      timeoutMs: 25_000,
    }),
  },
  'ilmu-mini': {
    id: 'ilmu-mini',
    tier: 'ilmu-api',
    description:
      'ILMU API ilmu-mini-v3.3 (200K context, reasoning_effort=none disables thinking for fast classification)',
    config: () => ({
      kind: 'openai-compat',
      model: process.env.ILMU_MINI_MODEL ?? 'ilmu-mini-v3.3',
      baseUrl: ILMU_BASE_URL(),
      apiKey: ILMU_KEY(),
      supportsLogprobs: true, // Auto-downgrades if ILMU endpoint omits logprobs
      supportsStrictJsonSchema: true,
      reasoningEffort: 'none',
      inputCostPerMillion: 0.08,
      outputCostPerMillion: 0.25,
      calibrationTemperature: 1.0,
      timeoutMs: 20_000,
    }),
  },
  'ilmu-glm': {
    id: 'ilmu-glm',
    tier: 'ilmu-api',
    description: 'ILMU API ilmu-glm-5.3 (1M context flagship coding model, reasoning_effort=low)',
    config: () => ({
      kind: 'openai-compat',
      model: 'ilmu-glm-5.3',
      baseUrl: ILMU_BASE_URL(),
      apiKey: ILMU_KEY(),
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      reasoningEffort: 'low',
      inputCostPerMillion: 1.17,
      cachedInputCostPerMillion: 0.22,
      outputCostPerMillion: 3.65,
      calibrationTemperature: 1.0,
      timeoutMs: 30_000,
    }),
  },
  'agy-hydrogen': {
    id: 'agy-hydrogen',
    tier: 'subscription-cli',
    description:
      'Antigravity subscription CLI (gemini-4-hydrogen-low, persistent warm stream-json worker with prefix caching)',
    config: () => ({
      kind: 'agy-cli',
      model: 'gemini-4-hydrogen-low',
      cliEffort: 'low',
      maxWarmTurns: 12,
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 30_000,
    }),
  },
  'agy-carbon': {
    id: 'agy-carbon',
    tier: 'subscription-cli',
    description:
      'Antigravity subscription CLI (gemini-4-carbon-low, balanced speed/quality persistent warm worker)',
    config: () => ({
      kind: 'agy-cli',
      model: 'gemini-4-carbon-low',
      cliEffort: 'low',
      maxWarmTurns: 12,
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 35_000,
    }),
  },
  'agy-neon': {
    id: 'agy-neon',
    tier: 'subscription-cli',
    description:
      'Antigravity subscription CLI (gemini-4-neon-low, high-accuracy persistent warm worker)',
    config: () => ({
      kind: 'agy-cli',
      model: 'gemini-4-neon-low',
      cliEffort: 'low',
      maxWarmTurns: 10,
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 40_000,
    }),
  },
  'agy-sonnet': {
    id: 'agy-sonnet',
    tier: 'subscription-cli',
    description: 'Antigravity subscription CLI (claude-sonnet-5-5-low, persistent warm worker)',
    config: () => ({
      kind: 'agy-cli',
      model: 'claude-sonnet-5-5-low',
      cliEffort: 'low',
      maxWarmTurns: 10,
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 40_000,
    }),
  },
  'kiro-haiku': {
    id: 'kiro-haiku',
    tier: 'subscription-cli',
    description: 'Kiro subscription CLI (claude-haiku-5.5, 0.06x credits)',
    config: () => ({
      kind: 'kiro-cli',
      model: 'claude-haiku-5.5',
      supportsLogprobs: false,
      supportsStrictJsonSchema: false,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 45_000,
    }),
  },
  'kiro-qwen': {
    id: 'kiro-qwen',
    tier: 'subscription-cli',
    description: 'Kiro subscription CLI (qwen3-coder-next, 0.05x credits - cheapest Kiro tier)',
    config: () => ({
      kind: 'kiro-cli',
      model: 'qwen3-coder-next',
      supportsLogprobs: false,
      supportsStrictJsonSchema: false,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 45_000,
    }),
  },
  'kiro-luna': {
    id: 'kiro-luna',
    tier: 'subscription-cli',
    description: 'Kiro subscription CLI (gpt-5.6-luna, 0.60x credits)',
    config: () => ({
      kind: 'kiro-cli',
      model: 'gpt-5.6-luna',
      supportsLogprobs: false,
      supportsStrictJsonSchema: false,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 45_000,
    }),
  },
  'kiro-glm': {
    id: 'kiro-glm',
    tier: 'subscription-cli',
    description: 'Kiro subscription CLI (glm-5, 0.50x credits)',
    config: () => ({
      kind: 'kiro-cli',
      model: 'glm-5',
      supportsLogprobs: false,
      supportsStrictJsonSchema: false,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
      timeoutMs: 45_000,
    }),
  },
  luna: {
    id: 'luna',
    tier: 'direct-api',
    description:
      'OpenAI GPT-6 Luna (reasoning_effort=none + true 1-token logprobs + strict json_schema)',
    config: () => ({
      kind: 'openai-compat',
      model: process.env.OPENAI_LUNA_MODEL ?? 'gpt-6-luna',
      baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      apiKey: process.env.OPENAI_API_KEY,
      supportsLogprobs: true,
      supportsStrictJsonSchema: true,
      reasoningEffort: 'none',
      inputCostPerMillion: 0.1,
      outputCostPerMillion: 0.5,
      calibrationTemperature: 1.0,
      timeoutMs: 15_000,
    }),
  },
  'luna-5.6': {
    id: 'luna-5.6',
    tier: 'direct-api',
    description: 'OpenAI GPT-5.6 Luna (reasoning_effort=none + 1-token logprobs)',
    config: () => ({
      kind: 'openai-compat',
      model: 'gpt-5.6-luna',
      baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      apiKey: process.env.OPENAI_API_KEY,
      supportsLogprobs: true,
      supportsStrictJsonSchema: true,
      reasoningEffort: 'none',
      inputCostPerMillion: 0.1,
      outputCostPerMillion: 0.5,
      calibrationTemperature: 1.0,
      timeoutMs: 15_000,
    }),
  },
  haiku: {
    id: 'haiku',
    tier: 'direct-api',
    description:
      'Anthropic Claude Haiku 5.5 (ephemeral prompt caching + forced tool_use structured outputs)',
    config: () => ({
      kind: 'anthropic',
      model: process.env.ANTHROPIC_HAIKU_MODEL ?? 'claude-haiku-5-5',
      baseUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1',
      apiKey: process.env.ANTHROPIC_API_KEY,
      supportsLogprobs: false,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0.1,
      cachedInputCostPerMillion: 0.01,
      outputCostPerMillion: 0.5,
      calibrationTemperature: 1.0,
      timeoutMs: 15_000,
    }),
  },
  mock: {
    id: 'mock',
    tier: 'offline',
    description: 'Deterministic local mock backend for offline testing and instant previews',
    config: () => ({
      kind: 'mock',
      model: 'mock-systemone-v1',
      supportsLogprobs: true,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: 1.0,
    }),
  },
};

export function isPresetName(name: string): name is ModelPresetName {
  return Object.prototype.hasOwnProperty.call(MODEL_PRESETS, name);
}

export function resolveProviderConfig(
  input?: string | ProviderConfig,
  overrides?: Partial<ProviderConfig>,
): ProviderConfig {
  if (typeof input === 'object' && input !== null) {
    return { ...input, ...overrides };
  }

  const selector = input?.trim() || detectDefaultPreset();

  if (isPresetName(selector)) {
    return { ...MODEL_PRESETS[selector].config(), ...overrides };
  }

  const lower = selector.toLowerCase();
  if (lower.startsWith('ilmu-') || lower.includes('glm')) {
    return {
      ...MODEL_PRESETS['ilmu-glm-flash'].config(),
      model: selector,
      ...overrides,
    };
  }
  if (lower.startsWith('gemini-4-')) {
    return {
      ...MODEL_PRESETS['agy-hydrogen'].config(),
      model: selector,
      ...overrides,
    };
  }
  if (lower.startsWith('claude')) {
    return {
      ...MODEL_PRESETS.haiku.config(),
      model: selector,
      ...overrides,
    };
  }
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return {
      ...MODEL_PRESETS.luna.config(),
      model: selector,
      ...overrides,
    };
  }

  return {
    kind: 'openai-compat',
    model: selector,
    baseUrl: process.env.ILMU_BASE_URL ?? process.env.OPENAI_BASE_URL ?? 'https://api.ilmu.ai/v1',
    apiKey: process.env.ILMU_API_KEY ?? process.env.OPENAI_API_KEY,
    supportsLogprobs: false,
    supportsStrictJsonSchema: true,
    ...overrides,
  };
}

/**
 * Subscription-first auto-detection (no extra external API billing unless explicitly configured):
 * Priority: SYSTEMONE_DEFAULT_MODEL -> local Antigravity CLI (`agy-hydrogen`) -> local Kiro CLI (`kiro-haiku`)
 * -> ILMU API (`ilmu-glm-flash`) -> Anthropic (`haiku`) -> OpenAI (`luna`) -> `mock`.
 */
export function detectDefaultPreset(): ModelPresetName {
  const envDefault = process.env.SYSTEMONE_DEFAULT_MODEL?.trim();
  if (envDefault && isPresetName(envDefault)) {
    return envDefault;
  }
  if (process.env.SYSTEMONE_PREFER_API === '1') {
    if (process.env.ILMU_API_KEY) return 'ilmu-glm-flash';
    if (process.env.ANTHROPIC_API_KEY) return 'haiku';
    if (process.env.OPENAI_API_KEY) return 'luna';
  }
  if (isCliInstalled('agy')) return 'agy-hydrogen';
  if (isCliInstalled('kiro-cli')) return 'kiro-haiku';
  if (process.env.ILMU_API_KEY) return 'ilmu-glm-flash';
  if (process.env.ANTHROPIC_API_KEY) return 'haiku';
  if (process.env.OPENAI_API_KEY) return 'luna';
  return 'mock';
}
