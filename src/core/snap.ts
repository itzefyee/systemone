import type {
  ChoiceAnswer,
  DecisionAnswer,
  DecisionQuestion,
  DecisionStrategy,
  NoulAnswer,
  ScoreAnswer,
  SnapRequest,
  SnapResponse,
  StateInput,
} from '../types.js';
import { snapRequestSchema } from '../types.js';
import { mergeUsage, type LLMProvider } from '../providers/index.js';
import { hashCacheKey, type LRUCache } from './cache.js';
import { serializeState } from './grounding.js';
import {
  aggregateOptionLogprobs,
  normalizeWeights,
  roundTo,
  softmaxWithTemperature,
} from './math.js';

const SINGLE_TOKEN_LETTERS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
];

const SINGLE_TOKEN_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

const LOGPROBS_SYSTEM_PROMPT =
  'You are Snap, a System One decision classifier. Read the STATE and pick the single best option label for the QUESTION. Respond with ONLY the single option label character and nothing else.';

const STRUCTURED_SYSTEM_PROMPT =
  'You are Snap, a System One decision classifier. Evaluate every question independently against the STATE and assign an integer likelihood weight from 0 to 100 for each allowed option (reflect relative plausibility; put all weight on one option only when completely certain). Output strictly through the required JSON schema.';

function stringifyValue(value: StateInput | null | undefined): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

interface OptionDescriptor {
  key: string;
  label: string;
  description: string;
}

function describeQuestionOptions(
  qId: string,
  q: DecisionQuestion,
): {
  prompt: string;
  options: OptionDescriptor[];
} {
  const instructions = q.instructions ? stringifyValue(q.instructions) : qId;
  if (q.type === 'noul') {
    const trueDesc = q.criteria?.true ? `YES (${stringifyValue(q.criteria.true)})` : 'YES / True';
    const falseDesc = q.criteria?.false ? `NO (${stringifyValue(q.criteria.false)})` : 'NO / False';
    return {
      prompt: instructions,
      options: [
        { key: 'true', label: 'A', description: trueDesc },
        { key: 'false', label: 'B', description: falseDesc },
      ],
    };
  }
  if (q.type === 'score') {
    return {
      prompt: instructions,
      options: q.criteria.map((desc, i) => ({
        key: String(i),
        label: SINGLE_TOKEN_DIGITS[i]!,
        description: stringifyValue(desc),
      })),
    };
  }
  const entries = Object.entries(q.criteria);
  return {
    prompt: instructions,
    options: entries.map(([optKey, desc], idx) => ({
      key: optKey,
      label: SINGLE_TOKEN_LETTERS[idx] ?? String(idx),
      description: desc ? `${optKey}: ${stringifyValue(desc)}` : optKey,
    })),
  };
}

function buildAnswerFromProbs(
  q: DecisionQuestion,
  optionKeys: string[],
  probs: number[],
): DecisionAnswer {
  if (q.type === 'noul') {
    const pTrue = roundTo(probs[0] ?? 0.5, 6);
    const answer: NoulAnswer = {
      type: 'noul',
      noul: pTrue,
      value: pTrue >= 0.5,
      confidence: roundTo(Math.max(pTrue, 1 - pTrue), 6),
    };
    return answer;
  }

  if (q.type === 'score') {
    const legend: Record<string, StateInput> = {};
    const probabilities: Record<string, number> = {};
    let expected = 0;
    let maxProb = 0;

    q.criteria.forEach((desc, idx) => {
      const k = String(idx);
      const p = roundTo(probs[idx] ?? 0, 6);
      legend[k] = desc;
      probabilities[k] = p;
      expected += idx * (probs[idx] ?? 0);
      if (p > maxProb) maxProb = p;
    });

    const answer: ScoreAnswer = {
      type: 'score',
      score: roundTo(expected, 4),
      confidence: roundTo(maxProb, 6),
      legend,
      probabilities,
    };
    return answer;
  }

  const probabilities: Record<string, number> = {};
  let bestChoice = optionKeys[0]!;
  let bestProb = -1;

  optionKeys.forEach((optKey, idx) => {
    const p = roundTo(probs[idx] ?? 0, 6);
    probabilities[optKey] = p;
    if (p > bestProb) {
      bestProb = p;
      bestChoice = optKey;
    }
  });

  const answer: ChoiceAnswer = {
    type: 'choice',
    choice: bestChoice,
    confidence: roundTo(Math.max(0, bestProb), 6),
    probabilities,
  };
  return answer;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  const runWorker = async (): Promise<void> => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function buildStructuredDecisionsSchema(
  questions: Record<string, DecisionQuestion>,
): Record<string, unknown> {
  const answersProps: Record<string, unknown> = {};
  const requiredQuestions: string[] = [];

  for (const [qId, q] of Object.entries(questions)) {
    requiredQuestions.push(qId);
    const { options } = describeQuestionOptions(qId, q);
    const optProps: Record<string, unknown> = {};
    const optRequired: string[] = [];
    for (const opt of options) {
      optProps[opt.key] = {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: opt.description,
      };
      optRequired.push(opt.key);
    }
    answersProps[qId] = {
      type: 'object',
      description: q.instructions ? stringifyValue(q.instructions) : qId,
      properties: optProps,
      required: optRequired,
      additionalProperties: false,
    };
  }

  return {
    type: 'object',
    properties: {
      answers: {
        type: 'object',
        properties: answersProps,
        required: requiredQuestions,
        additionalProperties: false,
      },
    },
    required: ['answers'],
    additionalProperties: false,
  };
}

function buildStructuredQuestionsPrompt(questions: Record<string, DecisionQuestion>): string {
  const blocks: string[] = ['Evaluate the following questions against the STATE above:\n'];
  for (const [qId, q] of Object.entries(questions)) {
    const { prompt, options } = describeQuestionOptions(qId, q);
    blocks.push(`Question "${qId}" (${q.type}): ${prompt}`);
    for (const opt of options) {
      blocks.push(`  - ${opt.key}: ${opt.description}`);
    }
  }
  blocks.push(
    '\nReturn integer weights (0-100) for every option under each question key in `answers`.',
  );
  return blocks.join('\n');
}

function extractWeightsForQuestion(
  rawAnswers: Record<string, unknown>,
  qId: string,
  options: OptionDescriptor[],
): number[] {
  const qObj = rawAnswers[qId];
  if (!qObj || typeof qObj !== 'object' || Array.isArray(qObj)) {
    return options.map(() => 1);
  }
  const map = qObj as Record<string, unknown>;
  return options.map((opt) => {
    const raw = map[opt.key];
    const num = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : 0;
  });
}

function canUseLogprobsForAll(questions: Record<string, DecisionQuestion>): boolean {
  for (const q of Object.values(questions)) {
    if (q.type === 'choice' && Object.keys(q.criteria).length > SINGLE_TOKEN_LETTERS.length) {
      return false;
    }
  }
  return true;
}

export async function runSnapDecision(
  provider: LLMProvider,
  rawRequest: SnapRequest,
  cache?: LRUCache<SnapResponse>,
): Promise<SnapResponse> {
  const startedAt = Date.now();
  const request = snapRequestSchema.parse(rawRequest);
  const maxChars =
    request.options?.maxStateChars ??
    (request.options?.max_state_tokens ? request.options.max_state_tokens * 4 : undefined);
  const { text: stateText, truncated } = serializeState(request.state, maxChars);
  const calibrationTemp =
    request.options?.calibrationTemperature ?? provider.config.calibrationTemperature ?? 1.0;

  let strategy: DecisionStrategy;
  if (request.options?.strategy) {
    strategy = request.options.strategy;
  } else if (
    provider.supportsLogprobs() &&
    typeof provider.singleTokenLogprobs === 'function' &&
    canUseLogprobsForAll(request.questions)
  ) {
    strategy = 'logprobs';
  } else {
    strategy = 'structured';
  }

  if (
    strategy === 'logprobs' &&
    (!provider.supportsLogprobs() ||
      typeof provider.singleTokenLogprobs !== 'function' ||
      !canUseLogprobsForAll(request.questions))
  ) {
    strategy = 'structured';
  }

  const cacheKey =
    cache && !request.options?.noCache
      ? hashCacheKey({
          op: 'snap',
          model: provider.config.model,
          strategy,
          calibrationTemp,
          stateText,
          images: request.images,
          questions: request.questions,
          consistencySamples: request.options?.consistencySamples,
        })
      : null;

  if (cache && cacheKey) {
    const hit = cache.get(cacheKey);
    if (hit) {
      return {
        ...hit,
        meta: {
          ...hit.meta,
          cached: true,
          latency_ms: Date.now() - startedAt,
        },
      };
    }
  }

  const cachedPrefix = `<STATE>\n${stateText}\n</STATE>`;
  const entries = Object.entries(request.questions);
  const concurrency = request.options?.maxConcurrency ?? 8;

  // Strategy A: True 1-token logprobs pass (parallel per question with shared KV prefix)
  if (strategy === 'logprobs' && provider.singleTokenLogprobs) {
    try {
      const results = await runWithConcurrency(entries, concurrency, async ([qId, q]) => {
        const { prompt, options } = describeQuestionOptions(qId, q);
        const optionLines = options.map((o) => `${o.label}: ${o.description}`).join('\n');
        const questionSuffix =
          `Question: ${prompt}\n` +
          `Options:\n${optionLines}\n\n` +
          `Answer with a single character (${options.map((o) => o.label).join(', ')}):`;

        const res = await provider.singleTokenLogprobs!({
          systemPrompt: LOGPROBS_SYSTEM_PROMPT,
          cachedPrefix,
          questionSuffix,
          images: request.images,
          allowedLabels: options.map((o) => o.label),
          topLogprobs: 20,
        });

        const optionLogprobs = aggregateOptionLogprobs(
          res.topLogprobs,
          options.map((o) => o.label),
        );
        const probs = softmaxWithTemperature(optionLogprobs, calibrationTemp);
        const answer = buildAnswerFromProbs(
          q,
          options.map((o) => o.key),
          probs,
        );
        return { qId, answer, usage: res.usage };
      });

      const answers: Record<string, DecisionAnswer> = {};
      for (const r of results) {
        answers[r.qId] = r.answer;
      }

      const response: SnapResponse = {
        model: provider.config.model,
        answers,
        usage: mergeUsage(results.map((r) => r.usage)),
        meta: {
          strategy: 'logprobs',
          calibration_temperature: calibrationTemp,
          cached: false,
          truncated,
          latency_ms: Date.now() - startedAt,
        },
      };

      if (cache && cacheKey) cache.set(cacheKey, response);
      return response;
    } catch (err) {
      if (!(err instanceof Error && err.message === 'LOGPROBS_UNSUPPORTED')) {
        throw err;
      }
      strategy = 'structured';
    }
  }

  // Strategy B & C: Batched structured pass (or multi-sample self-consistency)
  const jsonSchema = buildStructuredDecisionsSchema(request.questions);
  const taskPrompt = buildStructuredQuestionsPrompt(request.questions);
  const sampleCount =
    strategy === 'consistency' ? Math.max(2, request.options?.consistencySamples ?? 3) : 1;
  const temperature =
    strategy === 'consistency' ? (request.options?.consistencyTemperature ?? 0.7) : 0;

  const sampleIndices = Array.from({ length: sampleCount }, (_, i) => i);
  const sampleResults = await runWithConcurrency(sampleIndices, concurrency, async () => {
    return provider.structuredJson({
      systemPrompt: STRUCTURED_SYSTEM_PROMPT,
      cachedPrefix,
      taskPrompt,
      images: request.images,
      schemaName: 'systemone_snap',
      jsonSchema,
      temperature,
      maxTokens: Math.min(4096, Math.max(512, entries.length * 140)),
    });
  });

  const answers: Record<string, DecisionAnswer> = {};
  for (const [qId, q] of entries) {
    const { options } = describeQuestionOptions(qId, q);
    const optionKeys = options.map((o) => o.key);

    if (sampleCount === 1) {
      const rawAnswers = (sampleResults[0]!.data.answers ?? sampleResults[0]!.data) as Record<
        string,
        unknown
      >;
      const weights = extractWeightsForQuestion(rawAnswers, qId, options);
      const probs = normalizeWeights(weights, calibrationTemp);
      answers[qId] = buildAnswerFromProbs(q, optionKeys, probs);
    } else {
      const voteCounts = optionKeys.map(() => 0);
      const avgProbs = optionKeys.map(() => 0);

      for (const sample of sampleResults) {
        const rawAnswers = (sample.data.answers ?? sample.data) as Record<string, unknown>;
        const weights = extractWeightsForQuestion(rawAnswers, qId, options);
        const p = normalizeWeights(weights, 1.0);
        let topIdx = 0;
        let topVal = -1;
        p.forEach((val, idx) => {
          avgProbs[idx] = avgProbs[idx]! + val / sampleCount;
          if (val > topVal) {
            topVal = val;
            topIdx = idx;
          }
        });
        voteCounts[topIdx] = voteCounts[topIdx]! + 1;
      }

      const blended = optionKeys.map(
        (_, idx) => 0.7 * (voteCounts[idx]! / sampleCount) + 0.3 * avgProbs[idx]!,
      );
      const calibrated = normalizeWeights(blended, calibrationTemp);
      answers[qId] = buildAnswerFromProbs(q, optionKeys, calibrated);
    }
  }

  const response: SnapResponse = {
    model: provider.config.model,
    answers,
    usage: mergeUsage(sampleResults.map((s) => s.usage)),
    meta: {
      strategy,
      calibration_temperature: calibrationTemp,
      cached: false,
      truncated,
      latency_ms: Date.now() - startedAt,
    },
  };

  if (cache && cacheKey) cache.set(cacheKey, response);
  return response;
}
