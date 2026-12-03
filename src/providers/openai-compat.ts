import type { ImageInput, ProviderConfig, UsageStats } from '../types.js';
import {
  estimateCostUsd,
  extractJsonObject,
  normalizeImageData,
  type LLMProvider,
  type SingleTokenLogprobRequest,
  type SingleTokenLogprobResult,
  type StructuredJsonRequest,
  type StructuredJsonResult,
  type TopTokenLogprob,
} from './types.js';

interface EndpointCapabilities {
  logprobs: boolean;
  reasoningEffort: boolean;
  strictJsonSchema: boolean;
}

const capabilityCache = new Map<string, EndpointCapabilities>();

export function clearOpenAICapabilityCache(): void {
  capabilityCache.clear();
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
    };
    logprobs?: {
      content?: Array<{
        token: string;
        logprob: number;
        top_logprobs?: Array<{ token: string; logprob: number }>;
      }> | null;
    } | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
  error?: {
    message?: string;
    code?: string;
    param?: string;
  };
}

export class OpenAICompatProvider implements LLMProvider {
  readonly config: ProviderConfig;
  private readonly baseUrl: string;
  private readonly cacheKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    this.config = config;
    this.baseUrl = (config.baseUrl ?? 'https://api.ilmu.ai/v1').replace(/\/+$/, '');
    this.cacheKey = `${this.baseUrl}::${config.model}`;
    this.fetchImpl = fetchImpl;
  }

  private getCapabilities(): EndpointCapabilities {
    const existing = capabilityCache.get(this.cacheKey);
    if (existing) return existing;
    const initial: EndpointCapabilities = {
      logprobs: this.config.supportsLogprobs ?? true,
      reasoningEffort: this.config.reasoningEffort !== undefined,
      strictJsonSchema: this.config.supportsStrictJsonSchema ?? true,
    };
    capabilityCache.set(this.cacheKey, initial);
    return initial;
  }

  supportsLogprobs(): boolean {
    return this.getCapabilities().logprobs;
  }

  private buildUserContent(
    prefix: string,
    suffix: string,
    images?: ImageInput[],
  ): string | Array<Record<string, unknown>> {
    const combinedText = `${prefix}\n\n${suffix}`;
    if (!images || images.length === 0) {
      return combinedText;
    }
    const parts: Array<Record<string, unknown>> = [];
    for (const img of images) {
      const norm = normalizeImageData(img);
      parts.push({
        type: 'image_url',
        image_url: { url: norm.dataUri },
      });
    }
    parts.push({ type: 'text', text: combinedText });
    return parts;
  }

  private async postChat(body: Record<string, unknown>): Promise<OpenAIChatResponse> {
    const apiKey = this.config.apiKey ?? process.env.ILMU_API_KEY ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error(
        `Missing API key for provider "${this.config.model}" (${this.baseUrl}). Set ILMU_API_KEY (for ILMU API) or OPENAI_API_KEY, or pass apiKey in config.`,
      );
    }

    const timeoutMs = this.config.timeoutMs ?? 25_000;
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(this.config.headers ?? {}),
      },
      body: JSON.stringify({
        ...(this.config.extraBody ?? {}),
        ...body,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await res.text();
    let json: OpenAIChatResponse = {};
    try {
      json = JSON.parse(rawText) as OpenAIChatResponse;
    } catch {
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${this.baseUrl}: ${rawText.slice(0, 300)}`);
      }
      throw new Error(`Invalid JSON from ${this.baseUrl}: ${rawText.slice(0, 300)}`);
    }

    if (!res.ok) {
      const msg = json.error?.message ?? rawText.slice(0, 300);
      const err = new Error(`HTTP ${res.status} (${this.config.model}): ${msg}`);
      (err as Error & { status?: number; bodyMessage?: string }).status = res.status;
      (err as Error & { status?: number; bodyMessage?: string }).bodyMessage = msg.toLowerCase();
      throw err;
    }

    return json;
  }

  private toUsage(raw: OpenAIChatResponse['usage']): UsageStats {
    const prompt_tokens = raw?.prompt_tokens ?? 0;
    const completion_tokens = raw?.completion_tokens ?? 0;
    const total_tokens = raw?.total_tokens ?? prompt_tokens + completion_tokens;
    const cached_tokens = raw?.prompt_tokens_details?.cached_tokens ?? 0;
    const thinking_tokens = raw?.completion_tokens_details?.reasoning_tokens ?? 0;
    return {
      prompt_tokens,
      completion_tokens,
      total_tokens,
      ...(cached_tokens > 0 ? { cached_tokens } : {}),
      ...(thinking_tokens > 0 ? { thinking_tokens } : {}),
      passes: 1,
      estimated_cost_usd: estimateCostUsd(
        this.config,
        prompt_tokens,
        completion_tokens,
        cached_tokens,
      ),
    };
  }

  async singleTokenLogprobs(req: SingleTokenLogprobRequest): Promise<SingleTokenLogprobResult> {
    const caps = this.getCapabilities();
    if (!caps.logprobs) {
      throw new Error('LOGPROBS_UNSUPPORTED');
    }

    const buildBody = (): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: this.config.model,
        messages: [
          { role: 'system', content: req.systemPrompt },
          {
            role: 'user',
            content: this.buildUserContent(req.cachedPrefix, req.questionSuffix, req.images),
          },
        ],
        max_tokens: 1,
        temperature: 0,
        logprobs: true,
        top_logprobs: Math.min(20, Math.max(req.topLogprobs ?? 20, req.allowedLabels.length * 2)),
      };
      if (caps.reasoningEffort && this.config.reasoningEffort) {
        body.reasoning_effort = this.config.reasoningEffort;
      }
      return body;
    };

    let data: OpenAIChatResponse;
    try {
      data = await this.postChat(buildBody());
    } catch (err) {
      const msg = (err as { bodyMessage?: string }).bodyMessage ?? '';
      if (caps.reasoningEffort && (msg.includes('reasoning_effort') || msg.includes('reasoning'))) {
        caps.reasoningEffort = false;
        data = await this.postChat(buildBody());
      } else if (msg.includes('logprobs') || msg.includes('top_logprobs')) {
        caps.logprobs = false;
        throw new Error('LOGPROBS_UNSUPPORTED');
      } else {
        throw err;
      }
    }

    const choice = data.choices?.[0];
    const firstTokenLogprobs = choice?.logprobs?.content?.[0];
    if (!firstTokenLogprobs) {
      caps.logprobs = false;
      throw new Error('LOGPROBS_UNSUPPORTED');
    }

    const top: TopTokenLogprob[] = (firstTokenLogprobs.top_logprobs ?? []).map((t) => ({
      token: t.token,
      logprob: t.logprob,
    }));
    if (!top.some((t) => t.token === firstTokenLogprobs.token)) {
      top.unshift({ token: firstTokenLogprobs.token, logprob: firstTokenLogprobs.logprob });
    }

    return {
      token: (choice?.message?.content ?? firstTokenLogprobs.token).trim(),
      topLogprobs: top,
      usage: this.toUsage(data.usage),
    };
  }

  async structuredJson(req: StructuredJsonRequest): Promise<StructuredJsonResult> {
    const caps = this.getCapabilities();

    const buildBody = (mode: 'json_schema' | 'json_object' | 'plain'): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: this.config.model,
        messages: [
          { role: 'system', content: req.systemPrompt },
          {
            role: 'user',
            content: this.buildUserContent(req.cachedPrefix, req.taskPrompt, req.images),
          },
        ],
        temperature: req.temperature ?? 0,
        // Keep generous completion budget when reasoning_effort="low" (e.g. ilmu-glm-5.3-flash)
        max_tokens: req.maxTokens ?? 2048,
      };
      if (caps.reasoningEffort && this.config.reasoningEffort) {
        body.reasoning_effort = this.config.reasoningEffort;
      }
      if (req.requestLogprobs && caps.logprobs) {
        body.logprobs = true;
      }
      if (mode === 'json_schema') {
        body.response_format = {
          type: 'json_schema',
          json_schema: {
            name: req.schemaName,
            strict: false,
            schema: req.jsonSchema,
          },
        };
      } else if (mode === 'json_object') {
        body.response_format = { type: 'json_object' };
      }
      return body;
    };

    let mode: 'json_schema' | 'json_object' | 'plain' = caps.strictJsonSchema
      ? 'json_schema'
      : 'json_object';
    let data: OpenAIChatResponse | undefined;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        data = await this.postChat(buildBody(mode));
        break;
      } catch (err) {
        const msg = (err as { bodyMessage?: string }).bodyMessage ?? '';
        if (
          caps.reasoningEffort &&
          (msg.includes('reasoning_effort') || msg.includes('reasoning'))
        ) {
          caps.reasoningEffort = false;
          continue;
        }
        if (req.requestLogprobs && caps.logprobs && msg.includes('logprobs')) {
          caps.logprobs = false;
          continue;
        }
        if (
          mode === 'json_schema' &&
          (msg.includes('response_format') || msg.includes('json_schema'))
        ) {
          caps.strictJsonSchema = false;
          mode = 'json_object';
          continue;
        }
        if (mode === 'json_object' && msg.includes('response_format')) {
          mode = 'plain';
          continue;
        }
        throw err;
      }
    }

    if (!data) {
      throw new Error(`Failed structuredJson call on ${this.config.model}`);
    }

    const content = data.choices?.[0]?.message?.content ?? '';
    const parsed = extractJsonObject(content);
    const tokenLogprobs = data.choices?.[0]?.logprobs?.content?.map((c) => ({
      token: c.token,
      logprob: c.logprob,
    }));

    return {
      data: parsed,
      ...(tokenLogprobs && tokenLogprobs.length > 0 ? { tokenLogprobs } : {}),
      usage: this.toUsage(data.usage),
    };
  }
}
