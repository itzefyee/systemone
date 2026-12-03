import type { ProviderConfig, UsageStats } from '../types.js';
import {
  estimateCostUsd,
  normalizeImageData,
  type LLMProvider,
  type StructuredJsonRequest,
  type StructuredJsonResult,
} from './types.js';

interface AnthropicResponse {
  content?: Array<{
    type: string;
    name?: string;
    input?: Record<string, unknown>;
    text?: string;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  error?: {
    type?: string;
    message?: string;
  };
}

/**
 * Anthropic Messages API adapter optimized for Claude Haiku (claude-haiku-5-5):
 * - Uses ephemeral prompt caching on both system prompt & shared `state` block
 *   so multi-question or consistency-sampled calls pay 90% less on cached tokens.
 * - Uses forced `tool_choice` with the exact JSON Schema for zero-prose strict output.
 */
export class AnthropicProvider implements LLMProvider {
  readonly config: ProviderConfig;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    this.config = config;
    this.baseUrl = (config.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  supportsLogprobs(): boolean {
    return false;
  }

  private toUsage(raw: AnthropicResponse['usage']): UsageStats {
    const inputBase = raw?.input_tokens ?? 0;
    const cacheCreate = raw?.cache_creation_input_tokens ?? 0;
    const cacheRead = raw?.cache_read_input_tokens ?? 0;
    const prompt_tokens = inputBase + cacheCreate + cacheRead;
    const completion_tokens = raw?.output_tokens ?? 0;
    return {
      prompt_tokens,
      completion_tokens,
      total_tokens: prompt_tokens + completion_tokens,
      ...(cacheRead > 0 ? { cached_tokens: cacheRead } : {}),
      passes: 1,
      estimated_cost_usd: estimateCostUsd(this.config, prompt_tokens, completion_tokens, cacheRead),
    };
  }

  async structuredJson(req: StructuredJsonRequest): Promise<StructuredJsonResult> {
    const apiKey = this.config.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(
        `Missing API key for Anthropic provider "${this.config.model}". Set ANTHROPIC_API_KEY or pass apiKey in config.`,
      );
    }

    const userContent: Array<Record<string, unknown>> = [];

    if (req.images && req.images.length > 0) {
      for (const img of req.images) {
        const norm = normalizeImageData(img);
        userContent.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: norm.mediaType,
            data: norm.base64,
          },
        });
      }
    }

    // Put shared state in its own cache-controlled block so repeated/parallel queries hit Anthropic prompt cache
    userContent.push({
      type: 'text',
      text: req.cachedPrefix,
      cache_control: { type: 'ephemeral' },
    });
    userContent.push({
      type: 'text',
      text: req.taskPrompt,
    });

    const toolName = req.schemaName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: req.maxTokens ?? 2048,
      temperature: req.temperature ?? 0,
      system: [
        {
          type: 'text',
          text: req.systemPrompt,
          cache_control: { type: 'ephemeral' },
        },
      ],
      tools: [
        {
          name: toolName,
          description: 'Return strictly typed System One structured output.',
          input_schema: req.jsonSchema,
        },
      ],
      tool_choice: { type: 'tool', name: toolName },
      messages: [{ role: 'user', content: userContent }],
      ...(this.config.extraBody ?? {}),
    };

    const timeoutMs = this.config.timeoutMs ?? 20_000;
    const res = await this.fetchImpl(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        ...(this.config.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await res.text();
    let json: AnthropicResponse = {};
    try {
      json = JSON.parse(rawText) as AnthropicResponse;
    } catch {
      throw new Error(`HTTP ${res.status} from Anthropic: ${rawText.slice(0, 300)}`);
    }

    if (!res.ok) {
      const msg = json.error?.message ?? rawText.slice(0, 300);
      throw new Error(`HTTP ${res.status} (${this.config.model}): ${msg}`);
    }

    const toolUse = json.content?.find((b) => b.type === 'tool_use' && b.name === toolName);
    if (!toolUse?.input || typeof toolUse.input !== 'object') {
      throw new Error(`Anthropic response did not contain forced tool_use block "${toolName}".`);
    }

    return {
      data: toolUse.input,
      usage: this.toUsage(json.usage),
    };
  }
}
