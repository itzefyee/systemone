import { z } from 'zod';

// ============================================================================
// Shared Types (State, Media, Usage, Model Presets)
// ============================================================================

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type StateInput = string | JsonValue;

export interface ImageInput {
  /** Base64-encoded image bytes or data URI (e.g. "data:image/png;base64,...") */
  data: string;
  /** MIME type, inferred from data URI if omitted (defaults to "image/png") */
  mediaType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
}

export interface UsageStats {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens?: number;
  thinking_tokens?: number;
  passes: number;
  estimated_cost_usd?: number;
}

export type DecisionStrategy = 'logprobs' | 'structured' | 'consistency';

export type ModelPresetName =
  | 'ilmu-glm-flash'
  | 'ilmu-mini'
  | 'ilmu-glm'
  | 'agy-hydrogen'
  | 'agy-carbon'
  | 'agy-neon'
  | 'agy-sonnet'
  | 'kiro-haiku'
  | 'kiro-qwen'
  | 'kiro-luna'
  | 'kiro-glm'
  | 'luna'
  | 'luna-5.6'
  | 'haiku'
  | 'mock';

export type ProviderKind = 'openai-compat' | 'anthropic' | 'agy-cli' | 'kiro-cli' | 'mock';

export interface ProviderConfig {
  /** Provider transport kind */
  kind: ProviderKind;
  /** Exact API or CLI model identifier */
  model: string;
  /** Base URL for HTTP providers */
  baseUrl?: string;
  /** API key (falls back to provider-appropriate env var) */
  apiKey?: string;
  /** Extra HTTP headers */
  headers?: Record<string, string>;
  /** Whether the endpoint supports 1-token logprobs without forced thinking tokens */
  supportsLogprobs?: boolean;
  /** Whether the endpoint supports OpenAI-style strict json_schema response_format */
  supportsStrictJsonSchema?: boolean;
  /** Reasoning effort parameter to disable/minimize CoT overhead (e.g. "none", "low") */
  reasoningEffort?: 'none' | 'low' | 'minimal';
  /** CLI effort flag for subscription CLI providers */
  cliEffort?: 'low' | 'medium' | 'high';
  /** Max turns before recycling a warm persistent CLI worker (prevents unbounded context growth) */
  maxWarmTurns?: number;
  /** Extra vendor-specific body params */
  extraBody?: Record<string, unknown>;
  /** Per-million input token cost in USD (for usage cost estimation) */
  inputCostPerMillion?: number;
  /** Per-million cached input token cost in USD */
  cachedInputCostPerMillion?: number;
  /** Per-million output token cost in USD */
  outputCostPerMillion?: number;
  /** Default calibration temperature T for softmax(logits / T) */
  calibrationTemperature?: number;
  /** Request timeout in milliseconds */
  timeoutMs?: number;
}

// ============================================================================
// Snap (System One Decision Engine) API Types
// ============================================================================

export interface NoulQuestion {
  type: 'noul';
  instructions?: StateInput;
  criteria?: {
    true?: StateInput;
    false?: StateInput;
  };
}

export interface ChoiceQuestion {
  type: 'choice';
  instructions?: StateInput;
  /** Mapping of option ID -> optional description (null/empty means interpret by name) */
  criteria: Record<string, StateInput | null>;
}

export interface ScoreQuestion {
  type: 'score';
  instructions?: StateInput;
  /** Ordered descriptions starting at score 0 (up to 10 levels) */
  criteria: StateInput[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface DecisionOptions {
  /** Override auto-selected strategy ("logprobs" | "structured" | "consistency") */
  strategy?: DecisionStrategy;
  /** Number of parallel samples when strategy is "consistency" (default: 3) */
  consistencySamples?: number;
  /** Sampling temperature for self-consistency mode (default: 0.7) */
  consistencyTemperature?: number;
  /** Softmax temperature scaling T for calibration (default: provider or 1.0) */
  calibrationTemperature?: number;
  /** Max concurrent provider requests when evaluating questions in parallel (default: 8) */
  maxConcurrency?: number;
  /** Bypass local LRU cache for this request */
  noCache?: boolean;
  /** Maximum characters of serialized state before truncation */
  maxStateChars?: number;
  /** Alias for bounding state length by approximate token count (~4 chars/token) */
  max_state_tokens?: number;
}

export interface SnapRequest {
  /** Optional model preset name or raw model ID */
  model?: string;
  /** Input content (string, JSON object, or JSON array) */
  state: StateInput;
  /** Optional images attached to the state */
  images?: ImageInput[];
  /** Named typed questions to evaluate against state */
  questions: Record<string, DecisionQuestion>;
  /** Optional execution & calibration tuning */
  options?: DecisionOptions;
}

export type DecisionRequest = SnapRequest;

export interface NoulAnswer {
  type: 'noul';
  /** Probability of true / yes, in [0, 1] */
  noul: number;
  /** Convenience boolean (noul >= 0.5) */
  value: boolean;
  /** Confidence in the winning side: max(noul, 1 - noul) */
  confidence: number;
}

export interface ChoiceAnswer {
  type: 'choice';
  /** Name of the highest-probability choice */
  choice: string;
  /** Probability of the selected choice, in [0, 1] */
  confidence: number;
  /** Probability of each choice keyed by choice name, summing to ~1 */
  probabilities: Record<string, number>;
}

export interface ScoreAnswer {
  type: 'score';
  /** Probability-weighted expected score across rubric levels */
  score: number;
  /** Confidence in the modal score level, in [0, 1] */
  confidence: number;
  /** Score index ("0", "1", ...) mapped to its rubric description */
  legend: Record<string, StateInput>;
  /** Probability per score level ("0", "1", ...), summing to ~1 */
  probabilities: Record<string, number>;
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface SnapResponse {
  model: string;
  answers: Record<string, DecisionAnswer>;
  usage: UsageStats;
  meta: {
    strategy: DecisionStrategy;
    calibration_temperature: number;
    cached: boolean;
    truncated: boolean;
    latency_ms: number;
  };
}

export type DecisionResponse = SnapResponse;

// ============================================================================
// Sift (System One Extraction / Compute / Estimate / Forecast Engine) API Types
// ============================================================================

export type DurationUnit = 'seconds' | 'minutes' | 'hours' | 'days' | 'weeks' | 'months' | 'years';
export type ForecastInterval = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface BaseFieldSpec {
  instructions?: string;
  /** Defaults to true */
  nullable?: boolean;
  /** Threshold above which p_null forces value = null (default: 0.5) */
  null_threshold?: number;
  /** Require literal grounding in the source state */
  source_only?: boolean;
  /** Permit world-knowledge answers not explicitly in state */
  knowledge?: boolean;
}

export interface TextFieldSpec extends BaseFieldSpec {
  type: 'text';
}

export interface NumberFieldSpec extends BaseFieldSpec {
  type: 'number';
  decimals?: number;
  integer?: boolean;
  unit?: string;
}

export interface DateFieldSpec extends BaseFieldSpec {
  type: 'date';
}

export interface TimeFieldSpec extends BaseFieldSpec {
  type: 'time';
}

export interface DateTimeFieldSpec extends BaseFieldSpec {
  type: 'datetime';
}

export interface DurationFieldSpec extends BaseFieldSpec {
  type: 'duration';
  unit?: DurationUnit;
}

export interface BooleanFieldSpec extends BaseFieldSpec {
  type: 'boolean';
}

export interface EnumFieldSpec extends BaseFieldSpec {
  type: 'enum';
  values: string[];
}

export interface ObjectFieldSpec extends BaseFieldSpec {
  type: 'object';
  fields: Record<string, FieldSpec>;
}

export interface ListFieldSpec extends BaseFieldSpec {
  type: 'list';
  items:
    | 'text'
    | 'number'
    | 'date'
    | 'boolean'
    | TextFieldSpec
    | NumberFieldSpec
    | DateFieldSpec
    | BooleanFieldSpec
    | EnumFieldSpec
    | ObjectFieldSpec;
}

export interface ComputeFieldSpec extends BaseFieldSpec {
  type: 'compute';
  decimals?: number;
  integer?: boolean;
  unit?: string;
}

export interface EstimateFieldSpec extends BaseFieldSpec {
  type: 'estimate';
  min: number;
  max: number;
  step?: number;
  scale?: 'linear' | 'log';
  unit?: string;
}

export interface ForecastFieldSpec extends BaseFieldSpec {
  type: 'forecast';
  min: number;
  max: number;
  horizon: number;
  interval: ForecastInterval;
  step?: number;
  unit?: string;
}

export type FieldSpec =
  | TextFieldSpec
  | NumberFieldSpec
  | DateFieldSpec
  | TimeFieldSpec
  | DateTimeFieldSpec
  | DurationFieldSpec
  | BooleanFieldSpec
  | EnumFieldSpec
  | ObjectFieldSpec
  | ListFieldSpec
  | ComputeFieldSpec
  | EstimateFieldSpec
  | ForecastFieldSpec;

export interface SiftOptions {
  /** Include quantile intervals (p10, p25, p50, p75, p90) for estimate/forecast */
  include_quantiles?: boolean;
  /** Include the retained source text in the response */
  return_state_text?: boolean;
  /** Run each field in its own parallel pass (shares cached state prefix) */
  parallel_fields?: boolean;
  /** Number of self-consistency samples per request/field for empirical confidence (default: 1) */
  consistency_samples?: number;
  /** Max concurrent provider calls */
  max_concurrency?: number;
  /** Maximum characters of serialized state before truncation */
  max_state_chars?: number;
  /** Bypass local LRU cache */
  no_cache?: boolean;
}

export type ExtractOptions = SiftOptions;

export interface SiftRequest {
  model?: string;
  state: StateInput;
  images?: ImageInput[];
  /** Optional embedded PDFs (max 4 combined with images) */
  documents?: DocumentInput[];
  /** ISO date (YYYY-MM-DD) anchoring relative dates like "yesterday" or "next Friday" */
  reference_date?: string;
  fields: Record<string, FieldSpec>;
  options?: SiftOptions;
}

export type ExtractRequest = SiftRequest;

export interface DocumentInput {
  /** Base64-encoded PDF bytes or data URI (max 4 MiB each) */
  base64: string;
  content_type?: 'application/pdf';
}

export interface QuantileSummary {
  p10: number;
  p25?: number;
  p50: number;
  p75?: number;
  p90: number;
  /** Full 99-percentile distribution (p01..p99) when include_quantiles is enabled */
  percentiles?: Record<string, number>;
}

export interface ScalarFieldAnswer<T = unknown> {
  type: FieldSpec['type'];
  /** Final typed value, or null if absent / below null_threshold / failed source_only */
  value: T | null;
  /** What the model would have picked even when value is nulled out */
  guess: T | null;
  /** Whether the value satisfied all schema, grounding, and compute checks */
  valid: boolean;
  /** Whether extraction completed cleanly */
  complete: boolean;
  /** Confidence in the extracted answer in [0, 1] */
  confidence: number;
  /** Independent probability that the value is absent from the input, in [0, 1] */
  p_null: number;
  /** Exact [start, end] character span in state if uniquely grounded, else null */
  span: [number, number] | null;
  /** For compute fields, the verified arithmetic expression evaluated deterministically */
  expression?: string | null;
  /** Grounding / verification diagnostics */
  grounded?: boolean;
}

export interface EstimateFieldAnswer {
  type: 'estimate';
  /** Median estimate (p50), clamped to [min, max] */
  value: number | null;
  /** 80% prediction interval [p10, p90] */
  interval_80: [number, number] | null;
  quantiles?: QuantileSummary;
  valid: boolean;
  complete: boolean;
  confidence: number;
  p_null: number;
}

export interface ForecastStep {
  step: number;
  value: number;
  interval_80: [number, number];
  quantiles?: QuantileSummary;
}

export interface ForecastFieldAnswer {
  type: 'forecast';
  interval: ForecastInterval;
  horizon: number;
  /** Predicted median series of length `horizon` */
  value: number[] | null;
  /** Per-step median + 80% interval */
  steps: ForecastStep[];
  valid: boolean;
  complete: boolean;
  confidence: number;
  p_null: number;
}

export type FieldAnswer = ScalarFieldAnswer | EstimateFieldAnswer | ForecastFieldAnswer;

export interface SiftResponse {
  model: string;
  answers: Record<string, FieldAnswer>;
  truncated: boolean;
  state_text?: string;
  usage: UsageStats;
  meta: {
    cached: boolean;
    parallel_fields: boolean;
    consistency_samples: number;
    latency_ms: number;
  };
}

export type ExtractResponse = SiftResponse;

// ============================================================================
// Zod Validation Schemas (for HTTP Server, MCP Server, CLI, and SDK)
// ============================================================================

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);

const stateInputSchema = z.union([z.string(), jsonValueSchema]);

const imageInputSchema = z.object({
  data: z.string().min(1),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']).optional(),
});

const noulQuestionSchema = z.object({
  type: z.literal('noul'),
  instructions: stateInputSchema.optional(),
  criteria: z
    .object({
      true: stateInputSchema.optional(),
      false: stateInputSchema.optional(),
    })
    .optional(),
});

const choiceQuestionSchema = z.object({
  type: z.literal('choice'),
  instructions: stateInputSchema.optional(),
  criteria: z
    .record(z.union([stateInputSchema, z.null()]))
    .refine((obj) => Object.keys(obj).length >= 1 && Object.keys(obj).length <= 255, {
      message: 'choice criteria must have between 1 and 255 options',
    }),
});

const scoreQuestionSchema = z.object({
  type: z.literal('score'),
  instructions: stateInputSchema.optional(),
  criteria: z.array(stateInputSchema).min(1).max(10),
});

export const decisionQuestionSchema = z.discriminatedUnion('type', [
  noulQuestionSchema,
  choiceQuestionSchema,
  scoreQuestionSchema,
]);

export const snapRequestSchema = z.object({
  model: z.string().optional(),
  state: stateInputSchema,
  images: z.array(imageInputSchema).max(4).optional(),
  questions: z
    .record(decisionQuestionSchema)
    .refine((obj) => Object.keys(obj).length >= 1 && Object.keys(obj).length <= 64, {
      message: 'questions must contain between 1 and 64 entries',
    }),
  options: z
    .object({
      strategy: z.enum(['logprobs', 'structured', 'consistency']).optional(),
      consistencySamples: z.number().int().min(2).max(11).optional(),
      consistencyTemperature: z.number().min(0).max(2).optional(),
      calibrationTemperature: z.number().min(0.05).max(20).optional(),
      maxConcurrency: z.number().int().min(1).max(32).optional(),
      noCache: z.boolean().optional(),
      maxStateChars: z.number().int().min(100).optional(),
      max_state_tokens: z.number().int().min(32).optional(),
    })
    .optional(),
});

export const decisionRequestSchema = snapRequestSchema;

const baseFieldFields = {
  instructions: z.string().optional(),
  nullable: z.boolean().optional(),
  null_threshold: z.number().min(0).max(1).optional(),
  source_only: z.boolean().optional(),
  knowledge: z.boolean().optional(),
};

export const fieldSpecSchema: z.ZodType<FieldSpec> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), ...baseFieldFields }),
    z.object({
      type: z.literal('number'),
      ...baseFieldFields,
      decimals: z.number().int().min(0).max(10).optional(),
      integer: z.boolean().optional(),
      unit: z.string().optional(),
    }),
    z.object({ type: z.literal('date'), ...baseFieldFields }),
    z.object({ type: z.literal('time'), ...baseFieldFields }),
    z.object({ type: z.literal('datetime'), ...baseFieldFields }),
    z.object({
      type: z.literal('duration'),
      ...baseFieldFields,
      unit: z.enum(['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'years']).optional(),
    }),
    z.object({ type: z.literal('boolean'), ...baseFieldFields }),
    z.object({
      type: z.literal('enum'),
      ...baseFieldFields,
      values: z.array(z.string().min(1)).min(1),
    }),
    z.object({
      type: z.literal('object'),
      ...baseFieldFields,
      fields: z.record(fieldSpecSchema),
    }),
    z.object({
      type: z.literal('list'),
      ...baseFieldFields,
      items: z.union([
        z.enum(['text', 'number', 'date', 'boolean']),
        z.object({ type: z.literal('text'), ...baseFieldFields }),
        z.object({
          type: z.literal('number'),
          ...baseFieldFields,
          decimals: z.number().int().min(0).max(10).optional(),
          integer: z.boolean().optional(),
          unit: z.string().optional(),
        }),
        z.object({ type: z.literal('date'), ...baseFieldFields }),
        z.object({ type: z.literal('boolean'), ...baseFieldFields }),
        z.object({
          type: z.literal('enum'),
          ...baseFieldFields,
          values: z.array(z.string().min(1)).min(1),
        }),
        z.object({
          type: z.literal('object'),
          ...baseFieldFields,
          fields: z.record(fieldSpecSchema),
        }),
      ]),
    }),
    z.object({
      type: z.literal('compute'),
      ...baseFieldFields,
      decimals: z.number().int().min(0).max(10).optional(),
      integer: z.boolean().optional(),
      unit: z.string().optional(),
    }),
    z.object({
      type: z.literal('estimate'),
      ...baseFieldFields,
      min: z.number(),
      max: z.number(),
      step: z.number().positive().optional(),
      scale: z.enum(['linear', 'log']).optional(),
      unit: z.string().optional(),
    }),
    z.object({
      type: z.literal('forecast'),
      ...baseFieldFields,
      min: z.number(),
      max: z.number(),
      horizon: z.number().int().min(1).max(64),
      interval: z.enum(['minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']),
      step: z.number().positive().optional(),
      unit: z.string().optional(),
    }),
  ]),
);

export const siftRequestSchema = z.object({
  model: z.string().optional(),
  state: stateInputSchema,
  images: z.array(imageInputSchema).max(4).optional(),
  documents: z
    .array(
      z.object({
        base64: z.string().min(1),
        content_type: z.literal('application/pdf').optional(),
      }),
    )
    .max(4)
    .optional(),
  reference_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'reference_date must be YYYY-MM-DD')
    .optional(),
  fields: z.record(fieldSpecSchema).refine((obj) => Object.keys(obj).length >= 1, {
    message: 'fields must have at least 1 entry',
  }),
  options: z
    .object({
      include_quantiles: z.boolean().optional(),
      return_state_text: z.boolean().optional(),
      parallel_fields: z.boolean().optional(),
      consistency_samples: z.number().int().min(1).max(11).optional(),
      max_concurrency: z.number().int().min(1).max(32).optional(),
      max_state_chars: z.number().int().min(100).optional(),
      no_cache: z.boolean().optional(),
    })
    .optional(),
});

export const extractRequestSchema = siftRequestSchema;
