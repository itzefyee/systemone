import type { ImageInput, ProviderConfig, UsageStats } from '../types.js';

export interface TopTokenLogprob {
  token: string;
  logprob: number;
}

export interface SingleTokenLogprobRequest {
  systemPrompt: string;
  /** Shared prefix across parallel questions on the same state (maximizes KV prefix cache hits) */
  cachedPrefix: string;
  /** Question-specific suffix */
  questionSuffix: string;
  images?: ImageInput[];
  /** Allowed single-token option labels (e.g. ["A", "B", "C"]) */
  allowedLabels: string[];
  topLogprobs?: number;
}

export interface SingleTokenLogprobResult {
  token: string;
  topLogprobs: TopTokenLogprob[];
  usage: UsageStats;
}

export interface StructuredJsonRequest {
  systemPrompt: string;
  /** Static/shared state block placed first for ephemeral caching & prefix caching */
  cachedPrefix: string;
  /** Task-specific schema instructions */
  taskPrompt: string;
  images?: ImageInput[];
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  /** Request token-level logprobs if supported by the provider */
  requestLogprobs?: boolean;
}

export interface StructuredJsonResult {
  data: Record<string, unknown>;
  tokenLogprobs?: Array<{ token: string; logprob: number }>;
  usage: UsageStats;
}

export interface LLMProvider {
  readonly config: ProviderConfig;
  supportsLogprobs(): boolean;
  singleTokenLogprobs?(req: SingleTokenLogprobRequest): Promise<SingleTokenLogprobResult>;
  structuredJson(req: StructuredJsonRequest): Promise<StructuredJsonResult>;
  prewarm?(): Promise<void>;
  dispose?(): void;
}

export function estimateCostUsd(
  config: ProviderConfig,
  promptTokens: number,
  completionTokens: number,
  cachedTokens = 0,
): number | undefined {
  if (config.inputCostPerMillion === undefined && config.outputCostPerMillion === undefined) {
    return undefined;
  }
  const inRate = config.inputCostPerMillion ?? 0;
  const cachedRate = config.cachedInputCostPerMillion ?? inRate * 0.25;
  const outRate = config.outputCostPerMillion ?? 0;
  const uncachedPrompt = Math.max(0, promptTokens - cachedTokens);
  const inputCost = (uncachedPrompt / 1_000_000) * inRate + (cachedTokens / 1_000_000) * cachedRate;
  const outputCost = (completionTokens / 1_000_000) * outRate;
  return Math.round((inputCost + outputCost) * 1e8) / 1e8;
}

export function normalizeImageData(img: ImageInput): {
  mediaType: string;
  base64: string;
  dataUri: string;
} {
  const dataUriMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(img.data.trim());
  if (dataUriMatch) {
    const mediaType = dataUriMatch[1]!;
    const base64 = dataUriMatch[2]!;
    return { mediaType, base64, dataUri: img.data.trim() };
  }
  const mediaType = img.mediaType ?? 'image/png';
  const base64 = img.data.trim();
  return { mediaType, base64, dataUri: `data:${mediaType};base64,${base64}` };
}

export function mergeUsage(usages: UsageStats[]): UsageStats {
  let prompt_tokens = 0;
  let completion_tokens = 0;
  let total_tokens = 0;
  let cached_tokens = 0;
  let thinking_tokens = 0;
  let passes = 0;
  let cost = 0;
  let hasCost = false;

  for (const u of usages) {
    prompt_tokens += u.prompt_tokens;
    completion_tokens += u.completion_tokens;
    total_tokens += u.total_tokens;
    cached_tokens += u.cached_tokens ?? 0;
    thinking_tokens += u.thinking_tokens ?? 0;
    passes += u.passes;
    if (typeof u.estimated_cost_usd === 'number') {
      cost += u.estimated_cost_usd;
      hasCost = true;
    }
  }

  return {
    prompt_tokens,
    completion_tokens,
    total_tokens,
    ...(cached_tokens > 0 ? { cached_tokens } : {}),
    ...(thinking_tokens > 0 ? { thinking_tokens } : {}),
    passes,
    ...(hasCost ? { estimated_cost_usd: Math.round(cost * 1e8) / 1e8 } : {}),
  };
}

/** Strip ANSI terminal escape sequences (common in CLI stdout). */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '');
}

/**
 * Robustly extract a JSON object from model output, handling markdown fences,
 * ANSI escape codes, and surrounding prose.
 */
export function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = stripAnsi(raw).trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : cleaned;

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Walk balanced braces to find the first valid JSON object
    for (
      let start = candidate.indexOf('{');
      start !== -1;
      start = candidate.indexOf('{', start + 1)
    ) {
      let depth = 0;
      let inStr = false;
      let escape = false;
      for (let i = start; i < candidate.length; i++) {
        const ch = candidate[i]!;
        if (inStr) {
          if (escape) {
            escape = false;
          } else if (ch === '\\') {
            escape = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const slice = candidate.slice(start, i + 1);
            try {
              const parsed: unknown = JSON.parse(slice);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
              }
            } catch {
              break;
            }
          }
        }
      }
    }
  }

  throw new Error(`Model returned non-JSON object output: ${cleaned.slice(0, 240)}`);
}
