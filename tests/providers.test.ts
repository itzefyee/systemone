import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnthropicProvider,
  clearOpenAICapabilityCache,
  OpenAICompatProvider,
} from '../src/index.js';

describe('Provider wire formats & resilience', () => {
  beforeEach(() => {
    clearOpenAICapabilityCache();
  });

  it('sends reasoning_effort=none and logprobs=true for OpenAI Luna single-token pass', async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { content: 'A' },
              logprobs: {
                content: [
                  {
                    token: 'A',
                    logprob: -0.05,
                    top_logprobs: [
                      { token: 'A', logprob: -0.05 },
                      { token: 'B', logprob: -3.1 },
                    ],
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 1,
            total_tokens: 101,
            prompt_tokens_details: { cached_tokens: 80 },
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatProvider(
      {
        kind: 'openai-compat',
        model: 'gpt-6-luna',
        apiKey: 'test-key',
        reasoningEffort: 'none',
        supportsLogprobs: true,
        inputCostPerMillion: 0.1,
        outputCostPerMillion: 0.5,
      },
      mockFetch,
    );

    const res = await provider.singleTokenLogprobs({
      systemPrompt: 'sys',
      cachedPrefix: '<STATE>hello</STATE>',
      questionSuffix: 'Question?',
      allowedLabels: ['A', 'B'],
    });

    expect(capturedBody.model).toBe('gpt-6-luna');
    expect(capturedBody.reasoning_effort).toBe('none');
    expect(capturedBody.max_tokens).toBe(1);
    expect(capturedBody.logprobs).toBe(true);
    expect(res.token).toBe('A');
    expect(res.usage.cached_tokens).toBe(80);
    expect(res.usage.estimated_cost_usd).toBeDefined();
  });

  it('auto-downgrades reasoning_effort and json_schema on ILMU GLM-5.3-Flash compatible hosts', async () => {
    let attempt = 0;
    const mockFetch = vi.fn(async () => {
      attempt++;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }),
          { status: 400 },
        );
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({ error: { message: 'response_format json_schema is not supported' } }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok": true}' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatProvider(
      {
        kind: 'openai-compat',
        model: 'ilmu-glm-5.3-flash',
        baseUrl: 'https://api.ilmu.ai/v1',
        apiKey: 'test-ilmu-key',
        reasoningEffort: 'low',
        supportsStrictJsonSchema: true,
      },
      mockFetch,
    );

    const res = await provider.structuredJson({
      systemPrompt: 'sys',
      cachedPrefix: '<STATE>x</STATE>',
      taskPrompt: 'extract',
      schemaName: 'test_schema',
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    });

    expect(attempt).toBe(3);
    expect(res.data).toEqual({ ok: true });
  });

  it('sends ephemeral prompt caching and forced tool_choice for Anthropic Claude Haiku', async () => {
    let capturedBody: Record<string, unknown> = {};
    let capturedHeaders: Record<string, string> = {};

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedHeaders = init?.headers as Record<string, string>;
      return new Response(
        JSON.stringify({
          content: [{ type: 'tool_use', name: 'systemone_extract', input: { fields: { x: 1 } } }],
          usage: {
            input_tokens: 20,
            cache_read_input_tokens: 200,
            output_tokens: 30,
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const provider = new AnthropicProvider(
      {
        kind: 'anthropic',
        model: 'claude-haiku-5-5',
        apiKey: 'test-anthropic-key',
        inputCostPerMillion: 0.1,
        outputCostPerMillion: 0.5,
      },
      mockFetch,
    );

    const res = await provider.structuredJson({
      systemPrompt: 'sys',
      cachedPrefix: '<STATE>cached doc</STATE>',
      taskPrompt: 'extract x',
      schemaName: 'systemone_extract',
      jsonSchema: { type: 'object', properties: { fields: { type: 'object' } } },
    });

    expect(capturedHeaders['x-api-key']).toBe('test-anthropic-key');
    expect(capturedBody.tool_choice).toEqual({ type: 'tool', name: 'systemone_extract' });
    const messages = capturedBody.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(messages[0]!.content[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(res.data).toEqual({ fields: { x: 1 } });
    expect(res.usage.cached_tokens).toBe(200);
    expect(res.usage.prompt_tokens).toBe(220);
  });
});
