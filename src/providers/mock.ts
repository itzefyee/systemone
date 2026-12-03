import type { ProviderConfig } from '../types.js';
import type {
  LLMProvider,
  SingleTokenLogprobRequest,
  SingleTokenLogprobResult,
  StructuredJsonRequest,
  StructuredJsonResult,
} from './types.js';

export interface MockHandler {
  singleTokenLogprobs?: (
    req: SingleTokenLogprobRequest,
  ) => SingleTokenLogprobResult | Promise<SingleTokenLogprobResult>;
  structuredJson?: (
    req: StructuredJsonRequest,
  ) => StructuredJsonResult | Promise<StructuredJsonResult>;
}

/**
 * Deterministic offline mock provider for unit tests, E2E tests, and instant UI previews.
 */
export class MockProvider implements LLMProvider {
  readonly config: ProviderConfig;
  private readonly handlers?: MockHandler;

  constructor(config?: Partial<ProviderConfig>, handlers?: MockHandler) {
    this.config = {
      kind: 'mock',
      model: config?.model ?? 'mock-systemone-v1',
      supportsLogprobs: config?.supportsLogprobs ?? true,
      supportsStrictJsonSchema: true,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      calibrationTemperature: config?.calibrationTemperature ?? 1.0,
      ...config,
    };
    this.handlers = handlers;
  }

  supportsLogprobs(): boolean {
    return this.config.supportsLogprobs ?? true;
  }

  private scoreOverlap(stateLower: string, text: string): number {
    const words = text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3);
    if (words.length === 0) return 0;
    let hits = 0;
    for (const w of words) {
      if (stateLower.includes(w)) hits++;
    }
    return hits / Math.sqrt(words.length);
  }

  async singleTokenLogprobs(req: SingleTokenLogprobRequest): Promise<SingleTokenLogprobResult> {
    if (this.handlers?.singleTokenLogprobs) {
      return this.handlers.singleTokenLogprobs(req);
    }

    const stateLower = req.cachedPrefix.toLowerCase();
    const lines = req.questionSuffix.split('\n');
    const optionLines = new Map<string, string>();
    for (const line of lines) {
      const m = /^\s*([A-Z0-9])\s*[:.)-]\s*(.+)$/.exec(line);
      if (m) {
        optionLines.set(m[1]!, m[2]!);
      }
    }

    const rawScores = req.allowedLabels.map((label, idx) => {
      const desc = optionLines.get(label) ?? '';
      let score = this.scoreOverlap(stateLower, desc);
      if (req.allowedLabels.length === 2 && label === 'A' && desc.toLowerCase().includes('yes')) {
        const questionText = lines
          .filter((l) => l.startsWith('Question:'))
          .join(' ')
          .toLowerCase();
        const overlap = this.scoreOverlap(stateLower, questionText);
        score = overlap > 0.35 ? 2.4 : -1.2;
      } else if (
        req.allowedLabels.length === 2 &&
        label === 'B' &&
        desc.toLowerCase().includes('no')
      ) {
        score = 0;
      } else {
        score = score * 3.0 - idx * 0.05;
      }
      return score;
    });

    const maxScore = Math.max(...rawScores);
    const exps = rawScores.map((s) => Math.exp(s - maxScore));
    const sumExp = exps.reduce((a, b) => a + b, 0);
    const topLogprobs = req.allowedLabels.map((label, i) => ({
      token: label,
      logprob: Math.log(Math.max(exps[i]! / sumExp, 1e-9)),
    }));
    topLogprobs.sort((a, b) => b.logprob - a.logprob);

    const promptTokens = Math.ceil((req.cachedPrefix.length + req.questionSuffix.length) / 4);
    return {
      token: topLogprobs[0]!.token,
      topLogprobs,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: 1,
        total_tokens: promptTokens + 1,
        passes: 1,
        estimated_cost_usd: 0,
      },
    };
  }

  async structuredJson(req: StructuredJsonRequest): Promise<StructuredJsonResult> {
    if (this.handlers?.structuredJson) {
      return this.handlers.structuredJson(req);
    }

    const promptTokens = Math.ceil((req.cachedPrefix.length + req.taskPrompt.length) / 4);

    // Handle batched Snap decision schema
    const props = (req.jsonSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
    if (req.schemaName === 'systemone_snap' && props.answers) {
      const answersSchema = (props.answers.properties ?? {}) as Record<
        string,
        { properties?: Record<string, unknown> }
      >;
      const answers: Record<string, Record<string, number>> = {};
      const stateLower = req.cachedPrefix.toLowerCase();

      for (const [qId, qSchema] of Object.entries(answersSchema)) {
        const optionKeys = Object.keys(qSchema.properties ?? {});
        const weights: Record<string, number> = {};
        optionKeys.forEach((opt, idx) => {
          const hit = stateLower.includes(opt.toLowerCase()) ? 85 : 20 - idx;
          weights[opt] = Math.max(1, hit);
        });
        answers[qId] = weights;
      }

      return {
        data: { answers },
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 40,
          total_tokens: promptTokens + 40,
          passes: 1,
          estimated_cost_usd: 0,
        },
      };
    }

    // Handle Sift extraction schema with lightweight regex heuristics
    const fieldsOut: Record<string, unknown> = {};
    const fieldsProp = (props.fields?.properties ?? {}) as Record<string, Record<string, unknown>>;
    const text = req.cachedPrefix;

    for (const [name, fSchema] of Object.entries(fieldsProp)) {
      const desc = String(fSchema.description ?? '').toLowerCase();
      if (desc.includes('type=estimate')) {
        const nums = (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter(Number.isFinite);
        const avg = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : 50;
        fieldsOut[name] = {
          p10: avg * 0.85,
          p50: avg,
          p90: avg * 1.15,
          p_null: 0.05,
          confidence: 0.82,
        };
      } else if (desc.includes('type=forecast')) {
        const horizonMatch = /horizon=(\d+)/.exec(desc);
        const horizon = horizonMatch ? Number(horizonMatch[1]) : 3;
        const nums = (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter(Number.isFinite);
        const last = nums.length > 0 ? nums[nums.length - 1]! : 50;
        fieldsOut[name] = {
          steps: Array.from({ length: horizon }, (_, i) => ({
            p10: last + i - 3,
            p50: last + i + 1,
            p90: last + i + 5,
          })),
          p_null: 0.05,
          confidence: 0.8,
        };
      } else if (desc.includes('type=compute')) {
        const nums = (text.match(/\$\s*([\d,]+(?:\.\d+)?)/g) ?? []).map((s) =>
          Number(s.replace(/[$,\s]/g, '')),
        );
        const base = nums[0] ?? 100;
        fieldsOut[name] = {
          expression: `${base} * 0.08`,
          value: base * 0.08,
          p_null: 0.05,
          confidence: 0.9,
          source_quote: null,
        };
      } else if (desc.includes('type=date')) {
        const dateMatch = /\b\d{4}-\d{2}-\d{2}\b/.exec(text);
        fieldsOut[name] = {
          value: dateMatch ? dateMatch[0] : null,
          p_null: dateMatch ? 0.05 : 0.95,
          confidence: dateMatch ? 0.92 : 0.9,
          source_quote: dateMatch ? dateMatch[0] : null,
        };
      } else if (desc.includes('type=number')) {
        const currencyMatch = /\$\s*([\d,]+(?:\.\d+)?)/.exec(text);
        const strippedDates = text.replace(/\b\d{4}-\d{2}-\d{2}(?:T[\d:.Z+-]+)?\b/g, ' ');
        const plainMatch = currencyMatch ? null : /\b(\d[\d,]*(?:\.\d+)?)\b/.exec(strippedDates);
        const rawNum = currencyMatch?.[1] ?? plainMatch?.[1];
        const quote = currencyMatch?.[0] ?? plainMatch?.[0] ?? null;
        const val = rawNum ? Number(rawNum.replace(/,/g, '')) : null;
        fieldsOut[name] = {
          value: val,
          p_null: val !== null ? 0.05 : 0.95,
          confidence: 0.88,
          source_quote: quote,
        };
      } else if (desc.includes('type=boolean')) {
        fieldsOut[name] = {
          value: /true|yes|urgent|error|fail/i.test(text),
          p_null: 0.1,
          confidence: 0.85,
          source_quote: null,
        };
      } else if (desc.includes('type=list')) {
        fieldsOut[name] = {
          value: [],
          p_null: 0.2,
          confidence: 0.8,
          source_quote: null,
        };
      } else {
        const vendorMatch = /(?:from|vendor[:\s]+)\s*([A-Z][A-Za-z0-9 &.-]{2,32})/.exec(text);
        const val =
          name.includes('vendor') && vendorMatch ? vendorMatch[1]!.replace(/\.$/, '') : null;
        fieldsOut[name] = {
          value: val,
          p_null: val ? 0.05 : 0.92,
          confidence: val ? 0.91 : 0.88,
          source_quote: val,
        };
      }
    }

    return {
      data: { fields: fieldsOut },
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: 60,
        total_tokens: promptTokens + 60,
        passes: 1,
        estimated_cost_usd: 0,
      },
    };
  }
}
