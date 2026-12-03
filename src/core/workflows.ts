import type {
  ChoiceQuestion,
  DecisionAnswer,
  DecisionQuestion,
  FieldSpec,
  NoulAnswer,
  SiftRequest,
  SiftResponse,
  SnapRequest,
  SnapResponse,
  StateInput,
  UsageStats,
} from '../types.js';
import { serializeState } from './grounding.js';

export interface SystemOneRunner {
  snap(req: SnapRequest): Promise<SnapResponse>;
  sift(req: SiftRequest): Promise<SiftResponse>;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  [key: string]: unknown;
}

export interface PruneToolsRequest<T extends ToolDescriptor = ToolDescriptor> {
  state: StateInput;
  tools: T[];
  /** Maximum tools to keep (default: 10) */
  topK?: number;
  /** Minimum relevance probability to keep (default: 0.2) */
  minProbability?: number;
  /** Always keep these tool names regardless of score */
  alwaysInclude?: string[];
  model?: string;
}

export interface PruneToolsResult<T extends ToolDescriptor = ToolDescriptor> {
  selected: Array<{ tool: T; probability: number }>;
  droppedCount: number;
  originalCount: number;
  usage: UsageStats;
  latency_ms: number;
}

/**
 * Snap-powered Tool Pruning (e.g. pruning 40 candidate tools down to the top 10).
 * Evaluates each candidate tool with a fast System One `noul` question
 * and keeps only the top-K relevant tools.
 */
export async function pruneTools<T extends ToolDescriptor>(
  runner: SystemOneRunner,
  req: PruneToolsRequest<T>,
): Promise<PruneToolsResult<T>> {
  const startedAt = Date.now();
  const topK = req.topK ?? 10;
  const minProb = req.minProbability ?? 0.2;
  const alwaysSet = new Set(req.alwaysInclude ?? []);

  if (req.tools.length === 0) {
    return {
      selected: [],
      droppedCount: 0,
      originalCount: 0,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, passes: 0 },
      latency_ms: 0,
    };
  }

  const chunkSize = 64;
  const scored: Array<{ tool: T; probability: number }> = [];
  const usages: UsageStats[] = [];

  for (let offset = 0; offset < req.tools.length; offset += chunkSize) {
    const chunk = req.tools.slice(offset, offset + chunkSize);
    const questions: Record<string, DecisionQuestion> = {};
    chunk.forEach((tool, i) => {
      questions[`t_${offset + i}`] = {
        type: 'noul',
        instructions: `Is the tool "${tool.name}" (${tool.description}) relevant or useful for handling the STATE?`,
        criteria: {
          true: `Tool "${tool.name}" is directly relevant to the task in STATE.`,
          false: `Tool "${tool.name}" is unnecessary for the task in STATE.`,
        },
      };
    });

    const res = await runner.snap({
      model: req.model,
      state: req.state,
      questions,
    });
    usages.push(res.usage);

    chunk.forEach((tool, i) => {
      const ans = res.answers[`t_${offset + i}`] as NoulAnswer | undefined;
      const prob = alwaysSet.has(tool.name) ? 1.0 : (ans?.noul ?? 0);
      scored.push({ tool, probability: prob });
    });
  }

  scored.sort((a, b) => b.probability - a.probability);
  const selected = scored
    .filter(
      (entry, idx) =>
        alwaysSet.has(entry.tool.name) || (idx < topK && entry.probability >= minProb),
    )
    .slice(0, Math.max(topK, alwaysSet.size));

  const totalUsage: UsageStats = {
    prompt_tokens: usages.reduce((a, u) => a + u.prompt_tokens, 0),
    completion_tokens: usages.reduce((a, u) => a + u.completion_tokens, 0),
    total_tokens: usages.reduce((a, u) => a + u.total_tokens, 0),
    passes: usages.reduce((a, u) => a + u.passes, 0),
  };

  return {
    selected,
    droppedCount: req.tools.length - selected.length,
    originalCount: req.tools.length,
    usage: totalUsage,
    latency_ms: Date.now() - startedAt,
  };
}

export interface ShrinkContextRequest {
  state: StateInput;
  fields: Record<string, FieldSpec>;
  reference_date?: string;
  model?: string;
  parallel_fields?: boolean;
}

export interface ShrinkContextResult {
  /** Compact typed JSON containing only extracted values */
  distilled: Record<string, unknown>;
  /** Full Sift response with confidence, p_null, spans */
  raw: SiftResponse;
  /** Approximate token reduction achieved for downstream System 2 LLMs */
  compression: {
    input_chars: number;
    output_chars: number;
    estimated_input_tokens: number;
    estimated_output_tokens: number;
    reduction_percent: number;
  };
}

/**
 * Sift-powered Context Shrinking (distills verbose logs/documents into compact typed JSON).
 */
export async function shrinkContext(
  runner: SystemOneRunner,
  req: ShrinkContextRequest,
): Promise<ShrinkContextResult> {
  const { text: inputText } = serializeState(req.state);
  const raw = await runner.sift({
    model: req.model,
    state: req.state,
    reference_date: req.reference_date,
    fields: req.fields,
    options: {
      parallel_fields: req.parallel_fields,
    },
  });

  const distilled: Record<string, unknown> = {};
  for (const [k, ans] of Object.entries(raw.answers)) {
    distilled[k] = ans.value;
  }

  const outputText = JSON.stringify(distilled);
  const inputChars = Math.max(1, inputText.length);
  const outputChars = outputText.length;
  const estIn = Math.ceil(inputChars / 4);
  const estOut = Math.ceil(outputChars / 4);
  const reduction = Math.max(0, Math.round((1 - outputChars / inputChars) * 1000) / 10);

  return {
    distilled,
    raw,
    compression: {
      input_chars: inputChars,
      output_chars: outputChars,
      estimated_input_tokens: estIn,
      estimated_output_tokens: estOut,
      reduction_percent: reduction,
    },
  };
}

export interface RouteWithEscalationRequest<TEscalation = unknown> {
  state: StateInput;
  question: ChoiceQuestion | DecisionQuestion;
  /** Minimum confidence in [0, 1] required to trust System 1 without escalating (default: 0.85) */
  escalateBelow?: number;
  model?: string;
  /** Optional System 2 callback triggered ONLY when System 1 confidence < escalateBelow */
  onEscalate?: (context: {
    state: StateInput;
    system1Answer: DecisionAnswer;
    confidence: number;
  }) => Promise<TEscalation>;
}

export interface RouteWithEscalationResult<TEscalation = unknown> {
  escalated: boolean;
  confidence: number;
  system1: DecisionAnswer;
  escalationResult?: TEscalation;
  usage: UsageStats;
  latency_ms: number;
}

/**
 * System 1 -> System 2 Confidence-Gated Router:
 * Answers fast with Snap; only escalates to an expensive System 2 LLM when confidence < threshold.
 */
export async function routeWithEscalation<TEscalation = unknown>(
  runner: SystemOneRunner,
  req: RouteWithEscalationRequest<TEscalation>,
): Promise<RouteWithEscalationResult<TEscalation>> {
  const startedAt = Date.now();
  const threshold = req.escalateBelow ?? 0.85;

  const res = await runner.snap({
    model: req.model,
    state: req.state,
    questions: { route: req.question },
  });

  const answer = res.answers.route!;
  const confidence = answer.confidence;

  if (confidence >= threshold || !req.onEscalate) {
    return {
      escalated: confidence < threshold,
      confidence,
      system1: answer,
      usage: res.usage,
      latency_ms: Date.now() - startedAt,
    };
  }

  const escalationResult = await req.onEscalate({
    state: req.state,
    system1Answer: answer,
    confidence,
  });

  return {
    escalated: true,
    confidence,
    system1: answer,
    escalationResult,
    usage: res.usage,
    latency_ms: Date.now() - startedAt,
  };
}
