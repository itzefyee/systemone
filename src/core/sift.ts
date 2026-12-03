import type {
  ComputeFieldSpec,
  EstimateFieldAnswer,
  EstimateFieldSpec,
  FieldAnswer,
  FieldSpec,
  ForecastFieldAnswer,
  ForecastFieldSpec,
  ForecastStep,
  ListFieldSpec,
  NumberFieldSpec,
  ObjectFieldSpec,
  QuantileSummary,
  ScalarFieldAnswer,
  SiftRequest,
  SiftResponse,
} from '../types.js';
import { siftRequestSchema } from '../types.js';
import { mergeUsage, type LLMProvider } from '../providers/index.js';
import { hashCacheKey, type LRUCache } from './cache.js';
import {
  normalizeIsoDate,
  normalizeIsoDateTime,
  normalizeIsoTime,
  serializeState,
  verifyGrounding,
} from './grounding.js';
import { clampToGrid, evaluateSafeExpression, formatNumericValue, roundTo } from './math.js';

const SIFT_SYSTEM_PROMPT =
  'You are Sift, a System One structured extraction, computation, estimation, and forecasting engine. ' +
  'Read the STATE carefully and populate every requested field strictly according to its type and rules. ' +
  'CRITICAL HONESTY RULE: If a value is NOT present or cannot be determined from the STATE (and knowledge is not permitted), ' +
  'set `p_null` close to 1.0 (e.g. 0.95) and set `value` to null instead of guessing or fabricating. ' +
  'Always provide `source_quote` as an exact verbatim snippet copied from STATE whenever text evidence exists. ' +
  'For `compute` fields, write an explicit arithmetic `expression` using only numbers and operators (+, -, *, /, %, ^, parentheses, abs, round, floor, ceil, sqrt, min, max) so it can be deterministically verified.';

function clamp01(val: unknown, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return roundTo(Math.min(1, Math.max(0, n)), 4);
}

function buildValueJsonSchema(spec: FieldSpec): Record<string, unknown> {
  switch (spec.type) {
    case 'text':
      return { type: ['string', 'null'] };
    case 'number':
    case 'compute':
      return { type: ['number', 'null'] };
    case 'date':
      return { type: ['string', 'null'], description: 'ISO 8601 date YYYY-MM-DD or null' };
    case 'time':
      return {
        type: ['string', 'null'],
        description: 'ISO 8601 24h time HH:MM or HH:MM:SS or null',
      };
    case 'datetime':
      return { type: ['string', 'null'], description: 'ISO 8601 datetime or null' };
    case 'duration':
      return {
        type: ['number', 'null'],
        description: `Numeric duration in ${spec.unit ?? 'seconds'} or null`,
      };
    case 'boolean':
      return { type: ['boolean', 'null'] };
    case 'enum':
      return { type: ['string', 'null'], enum: [...spec.values, null] };
    case 'object': {
      const props: Record<string, unknown> = {};
      for (const [k, sub] of Object.entries(spec.fields)) {
        props[k] = buildValueJsonSchema(sub);
      }
      return {
        type: ['object', 'null'],
        properties: props,
        additionalProperties: false,
      };
    }
    case 'list': {
      const itemSchema = buildListItemSchema(spec.items);
      return {
        type: ['array', 'null'],
        items: itemSchema,
      };
    }
    case 'estimate':
    case 'forecast':
      return { type: 'object' };
  }
}

function buildListItemSchema(items: ListFieldSpec['items']): Record<string, unknown> {
  if (typeof items === 'string') {
    if (items === 'number') return { type: 'number' };
    if (items === 'boolean') return { type: 'boolean' };
    return { type: 'string' };
  }
  switch (items.type) {
    case 'number':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'enum':
      return { type: 'string', enum: items.values };
    case 'object': {
      const props: Record<string, unknown> = {};
      for (const [k, sub] of Object.entries(items.fields)) {
        props[k] = buildValueJsonSchema(sub);
      }
      return { type: 'object', properties: props, additionalProperties: false };
    }
    default:
      return { type: 'string' };
  }
}

function buildFieldExtractionSchema(name: string, spec: FieldSpec): Record<string, unknown> {
  const flags: string[] = [`type=${spec.type}`];
  if (spec.instructions) flags.push(spec.instructions);
  if (spec.source_only) flags.push('SOURCE_ONLY: must appear literally in STATE');
  if (spec.knowledge) flags.push('world knowledge permitted');
  if (spec.nullable === false) flags.push('non-nullable');

  if (spec.type === 'estimate') {
    flags.push(`bounds=[${spec.min}, ${spec.max}]`);
    if (spec.step) flags.push(`step=${spec.step}`);
    if (spec.unit) flags.push(`unit=${spec.unit}`);
    return {
      type: 'object',
      description: flags.join('; '),
      properties: {
        p10: { type: 'number', description: `10th percentile in [${spec.min}, ${spec.max}]` },
        p50: {
          type: 'number',
          description: `Median (50th percentile) in [${spec.min}, ${spec.max}]`,
        },
        p90: { type: 'number', description: `90th percentile in [${spec.min}, ${spec.max}]` },
        p_null: { type: 'number', minimum: 0, maximum: 1 },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['p10', 'p50', 'p90', 'p_null', 'confidence'],
      additionalProperties: false,
    };
  }

  if (spec.type === 'forecast') {
    flags.push(
      `horizon=${spec.horizon}`,
      `interval=${spec.interval}`,
      `bounds=[${spec.min}, ${spec.max}]`,
    );
    if (spec.step) flags.push(`step=${spec.step}`);
    return {
      type: 'object',
      description: flags.join('; '),
      properties: {
        steps: {
          type: 'array',
          minItems: spec.horizon,
          maxItems: spec.horizon,
          items: {
            type: 'object',
            properties: {
              p10: { type: 'number' },
              p50: { type: 'number' },
              p90: { type: 'number' },
            },
            required: ['p10', 'p50', 'p90'],
            additionalProperties: false,
          },
        },
        p_null: { type: 'number', minimum: 0, maximum: 1 },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['steps', 'p_null', 'confidence'],
      additionalProperties: false,
    };
  }

  if (spec.type === 'compute') {
    if (spec.unit) flags.push(`unit=${spec.unit}`);
    return {
      type: 'object',
      description: flags.join('; '),
      properties: {
        expression: {
          type: ['string', 'null'],
          description: 'Exact arithmetic expression using numbers from STATE (e.g. "1250 * 0.08")',
        },
        value: { type: ['number', 'null'] },
        source_quote: { type: ['string', 'null'] },
        p_null: { type: 'number', minimum: 0, maximum: 1 },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['expression', 'value', 'source_quote', 'p_null', 'confidence'],
      additionalProperties: false,
    };
  }

  // Emit `value` and `source_quote` FIRST, then `p_null` and `confidence` LAST to avoid position bias
  return {
    type: 'object',
    description: `${name}: ${flags.join('; ')}`,
    properties: {
      value: buildValueJsonSchema(spec),
      source_quote: {
        type: ['string', 'null'],
        description: 'Exact verbatim substring from STATE supporting the value, or null',
      },
      p_null: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Probability (0..1) that this information is absent from STATE',
      },
      confidence: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Confidence (0..1) in the extracted answer',
      },
    },
    required: ['value', 'source_quote', 'p_null', 'confidence'],
    additionalProperties: false,
  };
}

function buildBatchExtractionSchema(fields: Record<string, FieldSpec>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, spec] of Object.entries(fields)) {
    properties[name] = buildFieldExtractionSchema(name, spec);
    required.push(name);
  }
  return {
    type: 'object',
    properties: {
      fields: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
    },
    required: ['fields'],
    additionalProperties: false,
  };
}

function buildExtractionTaskPrompt(
  fields: Record<string, FieldSpec>,
  referenceDate?: string,
): string {
  const lines: string[] = [];
  if (referenceDate) {
    lines.push(`Reference date for relative date expressions: ${referenceDate}`);
  }
  lines.push('Extract the following typed fields from the STATE above:');
  for (const [name, spec] of Object.entries(fields)) {
    const parts: string[] = [`- "${name}" (${spec.type})`];
    if (spec.instructions) parts.push(`: ${spec.instructions}`);
    if (spec.type === 'enum') parts.push(` [allowed: ${spec.values.join(', ')}]`);
    if (spec.type === 'number' || spec.type === 'compute') {
      if (spec.integer) parts.push(' [integer]');
      if (typeof spec.decimals === 'number') parts.push(` [decimals=${spec.decimals}]`);
      if (spec.unit) parts.push(` [unit=${spec.unit}]`);
    }
    if (spec.type === 'duration' && spec.unit) parts.push(` [unit=${spec.unit}]`);
    if (spec.type === 'estimate') {
      parts.push(` [range: ${spec.min}..${spec.max}${spec.step ? `, step=${spec.step}` : ''}]`);
    }
    if (spec.type === 'forecast') {
      parts.push(` [horizon=${spec.horizon} ${spec.interval}(s), range: ${spec.min}..${spec.max}]`);
    }
    if (spec.source_only) parts.push(' [MUST appear literally in STATE]');
    lines.push(parts.join(''));
  }
  return lines.join('\n');
}

function makeQuantiles(
  p10: number,
  p50: number,
  p90: number,
  spec: { min: number; max: number; step?: number },
  includeFullPercentiles = false,
): QuantileSummary {
  const sorted = [
    clampToGrid(p10, spec.min, spec.max, spec.step),
    clampToGrid(p50, spec.min, spec.max, spec.step),
    clampToGrid(p90, spec.min, spec.max, spec.step),
  ].sort((a, b) => a - b);
  const lo = sorted[0]!;
  const mid = sorted[1]!;
  const hi = sorted[2]!;

  let percentiles: Record<string, number> | undefined;
  if (includeFullPercentiles) {
    percentiles = {};
    // Piecewise-linear monotonic interpolation across [min, p10, p50, p90, max] for p01..p99
    for (let p = 1; p <= 99; p++) {
      let raw: number;
      if (p <= 10) {
        const t = p / 10;
        raw = spec.min + t * (lo - spec.min);
      } else if (p <= 50) {
        const t = (p - 10) / 40;
        raw = lo + t * (mid - lo);
      } else if (p <= 90) {
        const t = (p - 50) / 40;
        raw = mid + t * (hi - mid);
      } else {
        const t = (p - 90) / 10;
        raw = hi + t * (spec.max - hi);
      }
      const key = `p${String(p).padStart(2, '0')}`;
      percentiles[key] = clampToGrid(raw, spec.min, spec.max, spec.step);
    }
  }

  return {
    p10: lo,
    p25: clampToGrid((lo + mid) / 2, spec.min, spec.max, spec.step),
    p50: mid,
    p75: clampToGrid((mid + hi) / 2, spec.min, spec.max, spec.step),
    p90: hi,
    ...(percentiles ? { percentiles } : {}),
  };
}

function coerceScalarValue(
  raw: unknown,
  spec: Exclude<FieldSpec, EstimateFieldSpec | ForecastFieldSpec>,
): { value: unknown; valid: boolean } {
  if (raw === null || raw === undefined) {
    return { value: null, valid: true };
  }

  switch (spec.type) {
    case 'text': {
      const s = typeof raw === 'string' ? raw.trim() : String(raw);
      return { value: s.length > 0 ? s : null, valid: true };
    }
    case 'number':
    case 'compute': {
      const numSpec = spec as NumberFieldSpec | ComputeFieldSpec;
      const n = typeof raw === 'number' ? raw : Number(String(raw).replace(/[,$\s]/g, ''));
      if (!Number.isFinite(n)) return { value: null, valid: false };
      return { value: formatNumericValue(n, numSpec), valid: true };
    }
    case 'duration': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n) || n < 0) return { value: null, valid: false };
      return { value: roundTo(n, 4), valid: true };
    }
    case 'date': {
      const d = normalizeIsoDate(raw);
      return { value: d, valid: d !== null };
    }
    case 'time': {
      const t = normalizeIsoTime(raw);
      return { value: t, valid: t !== null };
    }
    case 'datetime': {
      const dt = normalizeIsoDateTime(raw);
      return { value: dt, valid: dt !== null };
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return { value: raw, valid: true };
      if (raw === 'true' || raw === 1) return { value: true, valid: true };
      if (raw === 'false' || raw === 0) return { value: false, valid: true };
      return { value: null, valid: false };
    }
    case 'enum': {
      const s = String(raw).trim();
      const exact = spec.values.find((v) => v === s);
      if (exact) return { value: exact, valid: true };
      const ci = spec.values.find((v) => v.toLowerCase() === s.toLowerCase());
      if (ci) return { value: ci, valid: true };
      return { value: null, valid: false };
    }
    case 'object': {
      const objSpec = spec as ObjectFieldSpec;
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { value: null, valid: false };
      }
      const out: Record<string, unknown> = {};
      let allValid = true;
      for (const [subKey, subSpec] of Object.entries(objSpec.fields)) {
        if (subSpec.type === 'estimate' || subSpec.type === 'forecast') {
          out[subKey] = (raw as Record<string, unknown>)[subKey] ?? null;
          continue;
        }
        const coerced = coerceScalarValue((raw as Record<string, unknown>)[subKey], subSpec);
        out[subKey] = coerced.value;
        if (!coerced.valid) allValid = false;
      }
      return { value: out, valid: allValid };
    }
    case 'list': {
      if (!Array.isArray(raw)) return { value: null, valid: false };
      const itemSpec: FieldSpec =
        typeof spec.items === 'string' ? ({ type: spec.items } as FieldSpec) : spec.items;
      const out: unknown[] = [];
      let allValid = true;
      for (const item of raw) {
        if (itemSpec.type === 'estimate' || itemSpec.type === 'forecast') {
          out.push(item);
          continue;
        }
        const coerced = coerceScalarValue(item, itemSpec);
        if (!coerced.valid) allValid = false;
        if (coerced.value !== null) out.push(coerced.value);
      }
      return { value: out, valid: allValid };
    }
  }
}

function postProcessField(
  rawEntry: Record<string, unknown> | undefined,
  spec: FieldSpec,
  stateText: string,
  hasImages: boolean,
  includeQuantiles: boolean,
): FieldAnswer {
  const nullable = spec.nullable !== false;
  const nullThreshold = spec.null_threshold ?? 0.5;

  if (!rawEntry || typeof rawEntry !== 'object') {
    if (spec.type === 'estimate') {
      return {
        type: 'estimate',
        value: null,
        interval_80: null,
        valid: false,
        complete: false,
        confidence: 0,
        p_null: 1,
      };
    }
    if (spec.type === 'forecast') {
      return {
        type: 'forecast',
        interval: spec.interval,
        horizon: spec.horizon,
        value: null,
        steps: [],
        valid: false,
        complete: false,
        confidence: 0,
        p_null: 1,
      };
    }
    return {
      type: spec.type,
      value: null,
      guess: null,
      valid: false,
      complete: false,
      confidence: 0,
      p_null: 1,
      span: null,
    };
  }

  const pNull = clamp01(rawEntry.p_null, 0.5);
  const rawConfidence = clamp01(rawEntry.confidence, 0.5);

  if (spec.type === 'estimate') {
    const p10 = Number(rawEntry.p10);
    const p50 = Number(rawEntry.p50);
    const p90 = Number(rawEntry.p90);
    const finite = Number.isFinite(p10) && Number.isFinite(p50) && Number.isFinite(p90);
    if (!finite || (nullable && pNull >= nullThreshold)) {
      return {
        type: 'estimate',
        value: null,
        interval_80: null,
        valid: finite,
        complete: finite,
        confidence: rawConfidence,
        p_null: pNull,
      };
    }
    const q = makeQuantiles(p10, p50, p90, spec, includeQuantiles);
    const answer: EstimateFieldAnswer = {
      type: 'estimate',
      value: q.p50,
      interval_80: [q.p10, q.p90],
      ...(includeQuantiles ? { quantiles: q } : {}),
      valid: true,
      complete: true,
      confidence: rawConfidence,
      p_null: pNull,
    };
    return answer;
  }

  if (spec.type === 'forecast') {
    const rawSteps = Array.isArray(rawEntry.steps) ? rawEntry.steps : [];
    const steps: ForecastStep[] = [];
    for (let i = 0; i < Math.min(rawSteps.length, spec.horizon); i++) {
      const s = rawSteps[i] as Record<string, unknown>;
      const p10 = Number(s?.p10);
      const p50 = Number(s?.p50);
      const p90 = Number(s?.p90);
      if (!Number.isFinite(p10) || !Number.isFinite(p50) || !Number.isFinite(p90)) {
        continue;
      }
      const q = makeQuantiles(p10, p50, p90, spec, includeQuantiles);
      steps.push({
        step: i + 1,
        value: q.p50,
        interval_80: [q.p10, q.p90],
        ...(includeQuantiles ? { quantiles: q } : {}),
      });
    }
    const complete = steps.length === spec.horizon;
    if ((nullable && pNull >= nullThreshold) || steps.length === 0) {
      return {
        type: 'forecast',
        interval: spec.interval,
        horizon: spec.horizon,
        value: null,
        steps: [],
        valid: complete,
        complete,
        confidence: rawConfidence,
        p_null: pNull,
      };
    }
    const answer: ForecastFieldAnswer = {
      type: 'forecast',
      interval: spec.interval,
      horizon: spec.horizon,
      value: steps.map((s) => s.value),
      steps,
      valid: complete,
      complete,
      confidence: rawConfidence,
      p_null: pNull,
    };
    return answer;
  }

  if (spec.type === 'compute') {
    const expression = typeof rawEntry.expression === 'string' ? rawEntry.expression.trim() : null;
    const evaluated = expression ? evaluateSafeExpression(expression) : null;
    const fallbackCoerced = coerceScalarValue(rawEntry.value, spec);
    const computedValue =
      evaluated !== null
        ? formatNumericValue(evaluated, spec)
        : (fallbackCoerced.value as number | null);
    const valid = evaluated !== null || (fallbackCoerced.valid && computedValue !== null);
    const shouldNull = nullable && (pNull >= nullThreshold || computedValue === null);
    const answer: ScalarFieldAnswer<number> = {
      type: 'compute',
      value: shouldNull ? null : computedValue,
      guess: computedValue,
      valid: shouldNull ? true : valid,
      complete: true,
      confidence:
        evaluated !== null ? roundTo(Math.min(1, rawConfidence * 1.05), 4) : rawConfidence,
      p_null: computedValue === null ? Math.max(pNull, 0.9) : pNull,
      span: null,
      expression,
      grounded: evaluated !== null,
    };
    return answer;
  }

  const sourceQuote =
    typeof rawEntry.source_quote === 'string' && rawEntry.source_quote.trim().length > 0
      ? rawEntry.source_quote.trim()
      : null;
  const coerced = coerceScalarValue(rawEntry.value, spec);
  const guess = coerced.value;

  const { grounded, span } = verifyGrounding(stateText, guess, spec.type, sourceQuote, hasImages);

  let valid = coerced.valid;
  let effectivePNull = guess === null ? Math.max(pNull, 0.85) : pNull;
  let effectiveConfidence = rawConfidence;

  if (spec.source_only && guess !== null && !grounded) {
    valid = false;
    effectivePNull = Math.max(effectivePNull, 0.9);
    effectiveConfidence = Math.min(effectiveConfidence, 0.25);
  } else if (!grounded && !spec.knowledge && guess !== null && spec.type === 'text') {
    effectiveConfidence = roundTo(effectiveConfidence * 0.85, 4);
  }

  const shouldNull =
    guess === null ||
    (nullable && effectivePNull >= nullThreshold) ||
    (spec.source_only && !grounded && nullable);

  const answer: ScalarFieldAnswer = {
    type: spec.type,
    value: shouldNull ? null : guess,
    guess,
    valid,
    complete: true,
    confidence: effectiveConfidence,
    p_null: roundTo(effectivePNull, 4),
    span: shouldNull ? null : span,
    grounded,
  };
  return answer;
}

function mergeConsistentFieldAnswers(samples: FieldAnswer[]): FieldAnswer {
  if (samples.length === 1) return samples[0]!;
  const first = samples[0]!;

  if (first.type === 'estimate') {
    const ests = samples.filter((s): s is EstimateFieldAnswer => s.type === 'estimate');
    const nonNull = ests.filter((e) => e.value !== null && e.interval_80 !== null);
    const avgPNull = roundTo(ests.reduce((a, b) => a + b.p_null, 0) / ests.length, 4);
    if (nonNull.length === 0) {
      return { ...first, value: null, interval_80: null, p_null: avgPNull };
    }
    const med = (arr: number[]) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)]!;
    };
    const p50 = med(nonNull.map((e) => e.value!));
    const p10 = med(nonNull.map((e) => e.interval_80![0]));
    const p90 = med(nonNull.map((e) => e.interval_80![1]));
    return {
      ...nonNull[0]!,
      value: p50,
      interval_80: [p10, p90],
      confidence: roundTo(nonNull.length / ests.length, 4),
      p_null: avgPNull,
    };
  }

  if (first.type === 'forecast') {
    return first;
  }

  const scalars = samples.filter(
    (s): s is ScalarFieldAnswer => s.type !== 'estimate' && s.type !== 'forecast',
  );
  const counts = new Map<string, { count: number; representative: ScalarFieldAnswer }>();
  for (const s of scalars) {
    const key = JSON.stringify(s.value);
    const prev = counts.get(key);
    if (prev) {
      prev.count++;
    } else {
      counts.set(key, { count: 1, representative: s });
    }
  }
  let best = { count: 0, representative: scalars[0]! };
  for (const entry of counts.values()) {
    if (entry.count > best.count) best = entry;
  }
  const agreement = best.count / scalars.length;
  const avgPNull = roundTo(scalars.reduce((a, b) => a + b.p_null, 0) / scalars.length, 4);
  return {
    ...best.representative,
    confidence: roundTo(agreement, 4),
    p_null: avgPNull,
  };
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < items.length) {
        const i = nextIdx++;
        results[i] = await worker(items[i]!);
      }
    }),
  );
  return results;
}

export async function runSiftExtract(
  provider: LLMProvider,
  rawRequest: SiftRequest,
  cache?: LRUCache<SiftResponse>,
): Promise<SiftResponse> {
  const startedAt = Date.now();
  const request = siftRequestSchema.parse(rawRequest);
  const { text: stateText, truncated } = serializeState(
    request.state,
    request.options?.max_state_chars,
  );
  const parallelFields = request.options?.parallel_fields ?? false;
  const consistencySamples = Math.max(1, request.options?.consistency_samples ?? 1);
  const includeQuantiles = request.options?.include_quantiles ?? false;
  const concurrency = request.options?.max_concurrency ?? 8;
  const hasImages = Boolean(request.images && request.images.length > 0);

  const cacheKey =
    cache && !request.options?.no_cache
      ? hashCacheKey({
          op: 'sift',
          model: provider.config.model,
          stateText,
          images: request.images,
          reference_date: request.reference_date,
          fields: request.fields,
          parallelFields,
          consistencySamples,
          includeQuantiles,
        })
      : null;

  if (cache && cacheKey) {
    const hit = cache.get(cacheKey);
    if (hit) {
      return {
        ...hit,
        ...(request.options?.return_state_text ? { state_text: stateText } : {}),
        meta: {
          ...hit.meta,
          cached: true,
          latency_ms: Date.now() - startedAt,
        },
      };
    }
  }

  const cachedPrefix = `<STATE>\n${stateText}\n</STATE>`;
  const fieldEntries = Object.entries(request.fields);
  const allUsages = [];
  const perFieldSamples = new Map<string, FieldAnswer[]>();
  for (const [name] of fieldEntries) {
    perFieldSamples.set(name, []);
  }

  if (parallelFields) {
    const jobs: Array<{ name: string; spec: FieldSpec; sampleIdx: number }> = [];
    for (const [name, spec] of fieldEntries) {
      for (let s = 0; s < consistencySamples; s++) {
        jobs.push({ name, spec, sampleIdx: s });
      }
    }

    const jobResults = await runWithConcurrency(jobs, concurrency, async (job) => {
      const singleFields = { [job.name]: job.spec };
      const res = await provider.structuredJson({
        systemPrompt: SIFT_SYSTEM_PROMPT,
        cachedPrefix,
        taskPrompt: buildExtractionTaskPrompt(singleFields, request.reference_date),
        images: request.images,
        schemaName: `systemone_sift_${job.name}`,
        jsonSchema: buildBatchExtractionSchema(singleFields),
        temperature: consistencySamples > 1 ? 0.4 : 0,
        maxTokens: 1024,
      });
      const fieldsMap = (res.data.fields ?? res.data) as Record<string, Record<string, unknown>>;
      const answer = postProcessField(
        fieldsMap[job.name],
        job.spec,
        stateText,
        hasImages,
        includeQuantiles,
      );
      return { name: job.name, answer, usage: res.usage };
    });

    for (const r of jobResults) {
      perFieldSamples.get(r.name)!.push(r.answer);
      allUsages.push(r.usage);
    }
  } else {
    const jsonSchema = buildBatchExtractionSchema(request.fields);
    const taskPrompt = buildExtractionTaskPrompt(request.fields, request.reference_date);
    const indices = Array.from({ length: consistencySamples }, (_, i) => i);

    const passResults = await runWithConcurrency(indices, concurrency, async () => {
      return provider.structuredJson({
        systemPrompt: SIFT_SYSTEM_PROMPT,
        cachedPrefix,
        taskPrompt,
        images: request.images,
        schemaName: 'systemone_sift',
        jsonSchema,
        temperature: consistencySamples > 1 ? 0.4 : 0,
        maxTokens: Math.min(4096, Math.max(768, fieldEntries.length * 200)),
      });
    });

    for (const res of passResults) {
      allUsages.push(res.usage);
      const fieldsMap = (res.data.fields ?? res.data) as Record<string, Record<string, unknown>>;
      for (const [name, spec] of fieldEntries) {
        const answer = postProcessField(
          fieldsMap[name],
          spec,
          stateText,
          hasImages,
          includeQuantiles,
        );
        perFieldSamples.get(name)!.push(answer);
      }
    }
  }

  const answers: Record<string, FieldAnswer> = {};
  let anyIncompleteOrInvalid = false;
  for (const [name] of fieldEntries) {
    const merged = mergeConsistentFieldAnswers(perFieldSamples.get(name)!);
    answers[name] = merged;
    if (!merged.valid || !merged.complete) {
      anyIncompleteOrInvalid = true;
    }
  }

  const response: SiftResponse = {
    model: provider.config.model,
    answers,
    truncated: truncated || anyIncompleteOrInvalid,
    ...(request.options?.return_state_text ? { state_text: stateText } : {}),
    usage: mergeUsage(allUsages),
    meta: {
      cached: false,
      parallel_fields: parallelFields,
      consistency_samples: consistencySamples,
      latency_ms: Date.now() - startedAt,
    },
  };

  if (cache && cacheKey) cache.set(cacheKey, response);
  return response;
}
