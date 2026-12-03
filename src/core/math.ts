/**
 * Numerical math, probability calibration (temperature scaling + ECE),
 * and safe deterministic arithmetic evaluation for System One models.
 */

export function logSumExp(values: number[]): number {
  if (values.length === 0) return -Infinity;
  let maxVal = -Infinity;
  for (const v of values) {
    if (v > maxVal) maxVal = v;
  }
  if (!Number.isFinite(maxVal)) return -Infinity;
  let sum = 0;
  for (const v of values) {
    sum += Math.exp(v - maxVal);
  }
  return maxVal + Math.log(sum);
}

/**
 * Numerically stable softmax with temperature scaling: softmax(logits / T).
 * Preserves argmax while calibrating probability sharpness.
 */
export function softmaxWithTemperature(logits: number[], temperature = 1.0): number[] {
  if (logits.length === 0) return [];
  const t = Math.max(1e-6, temperature);
  const scaled = logits.map((x) => x / t);
  let maxVal = -Infinity;
  for (const v of scaled) {
    if (v > maxVal) maxVal = v;
  }
  if (!Number.isFinite(maxVal)) {
    // Uniform fallback when all logits are -Infinity
    const u = 1 / logits.length;
    return logits.map(() => u);
  }
  const exps = scaled.map((v) => (Number.isFinite(v) ? Math.exp(v - maxVal) : 0));
  const sum = exps.reduce((a, b) => a + b, 0);
  if (sum <= 0 || !Number.isFinite(sum)) {
    const u = 1 / logits.length;
    return logits.map(() => u);
  }
  return exps.map((e) => e / sum);
}

/**
 * Convert non-negative model weights (e.g. 0..100 scores from a non-logprob model)
 * into a normalized probability distribution with optional temperature scaling.
 */
export function normalizeWeights(weights: number[], temperature = 1.0): number[] {
  if (weights.length === 0) return [];
  const cleaned = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sum = cleaned.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    const u = 1 / weights.length;
    return weights.map(() => u);
  }
  const probs = cleaned.map((w) => w / sum);
  if (Math.abs(temperature - 1.0) < 1e-6) {
    return probs;
  }
  const eps = 1e-9;
  const pseudoLogits = probs.map((p) => Math.log(Math.max(p, eps)));
  return softmaxWithTemperature(pseudoLogits, temperature);
}

/**
 * Aggregate token logprobs across case and leading-whitespace BPE variants.
 * Example: for label "A", combines logprobs of "A", " A", "a", " a".
 */
export function aggregateOptionLogprobs(
  topLogprobs: Array<{ token: string; logprob: number }>,
  optionLabels: string[],
  missingFloorLogprob = -25,
): number[] {
  const buckets: number[][] = optionLabels.map(() => []);
  const labelMap = new Map<string, number>();
  optionLabels.forEach((label, idx) => {
    labelMap.set(label.trim().toLowerCase(), idx);
  });

  for (const entry of topLogprobs) {
    const normalized = entry.token.trim().toLowerCase();
    const idx = labelMap.get(normalized);
    if (idx !== undefined && Number.isFinite(entry.logprob)) {
      buckets[idx]!.push(entry.logprob);
    }
  }

  return buckets.map((b) => (b.length > 0 ? logSumExp(b) : missingFloorLogprob));
}

export interface CalibrationSample {
  /** Raw option logits (or log-probabilities) aligned with correctIndex */
  logits: number[];
  /** Ground truth winning option index */
  correctIndex: number;
}

export interface CalibrationBin {
  range: string;
  count: number;
  meanConfidence: number;
  accuracy: number;
}

export interface ECEResult {
  ece: number;
  bins: CalibrationBin[];
}

/**
 * Expected Calibration Error (ECE) across equal-width confidence bins.
 */
export function computeECE(confidences: number[], correct: boolean[], numBins = 10): ECEResult {
  const n = Math.min(confidences.length, correct.length);
  if (n === 0) return { ece: 0, bins: [] };

  let ece = 0;
  const bins: CalibrationBin[] = [];

  for (let b = 0; b < numBins; b++) {
    const lo = b / numBins;
    const hi = (b + 1) / numBins;
    const indices: number[] = [];
    for (let i = 0; i < n; i++) {
      const s = confidences[i]!;
      if ((s > lo || (b === 0 && s >= lo)) && s <= hi) {
        indices.push(i);
      }
    }
    if (indices.length === 0) continue;
    const meanConfidence =
      indices.reduce((acc, idx) => acc + confidences[idx]!, 0) / indices.length;
    const accuracy = indices.reduce((acc, idx) => acc + (correct[idx] ? 1 : 0), 0) / indices.length;
    ece += (indices.length / n) * Math.abs(accuracy - meanConfidence);
    bins.push({
      range: `${lo.toFixed(1)}-${hi.toFixed(1)}`,
      count: indices.length,
      meanConfidence: roundTo(meanConfidence, 4),
      accuracy: roundTo(accuracy, 4),
    });
  }

  return { ece: roundTo(ece, 4), bins };
}

/**
 * Fit optimal softmax temperature T in [0.05, 20] via golden-section search
 * minimizing mean negative log-likelihood (NLL) on labeled logits.
 */
export function fitTemperature(samples: CalibrationSample[]): {
  temperature: number;
  rawNLL: number;
  calibratedNLL: number;
  rawECE: number;
  calibratedECE: number;
} {
  if (samples.length === 0) {
    return {
      temperature: 1.0,
      rawNLL: 0,
      calibratedNLL: 0,
      rawECE: 0,
      calibratedECE: 0,
    };
  }

  const evalNLL = (t: number): number => {
    let total = 0;
    for (const s of samples) {
      const probs = softmaxWithTemperature(s.logits, t);
      const p = Math.max(probs[s.correctIndex] ?? 1e-12, 1e-12);
      total += -Math.log(p);
    }
    return total / samples.length;
  };

  // Golden-section search on log(T) for smooth scale invariance across [0.05, 20]
  const phi = (Math.sqrt(5) - 1) / 2;
  let a = Math.log(0.05);
  let b = Math.log(20.0);
  let c = b - phi * (b - a);
  let d = a + phi * (b - a);
  let fc = evalNLL(Math.exp(c));
  let fd = evalNLL(Math.exp(d));

  for (let iter = 0; iter < 60; iter++) {
    if (fc < fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - phi * (b - a);
      fc = evalNLL(Math.exp(c));
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + phi * (b - a);
      fd = evalNLL(Math.exp(d));
    }
  }

  const bestT = roundTo(Math.exp((a + b) / 2), 4);
  const rawNLL = roundTo(evalNLL(1.0), 4);
  const calibratedNLL = roundTo(evalNLL(bestT), 4);

  const evalECE = (t: number): number => {
    const confs: number[] = [];
    const hits: boolean[] = [];
    for (const s of samples) {
      const probs = softmaxWithTemperature(s.logits, t);
      let bestIdx = 0;
      let bestProb = -1;
      for (let i = 0; i < probs.length; i++) {
        if (probs[i]! > bestProb) {
          bestProb = probs[i]!;
          bestIdx = i;
        }
      }
      confs.push(bestProb);
      hits.push(bestIdx === s.correctIndex);
    }
    return computeECE(confs, hits).ece;
  };

  return {
    temperature: bestT,
    rawNLL,
    calibratedNLL,
    rawECE: evalECE(1.0),
    calibratedECE: evalECE(bestT),
  };
}

export function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatNumericValue(
  value: number,
  options?: { decimals?: number; integer?: boolean },
): number {
  if (options?.integer) {
    return Math.round(value);
  }
  if (typeof options?.decimals === 'number') {
    return roundTo(value, options.decimals);
  }
  return value;
}

export function clampToGrid(value: number, min: number, max: number, step?: number): number {
  const clamped = Math.min(max, Math.max(min, value));
  if (!step || step <= 0) return clamped;
  const snapped = min + Math.round((clamped - min) / step) * step;
  const decimals = Math.max(0, (step.toString().split('.')[1] ?? '').length);
  return roundTo(Math.min(max, Math.max(min, snapped)), decimals);
}

// ============================================================================
// Safe Deterministic Arithmetic Expression Evaluator (No eval / new Function)
// Supports: numbers, + - * / % ^, parentheses, abs/round/floor/ceil/sqrt/min/max
// ============================================================================

type ExprToken =
  | { type: 'num'; value: number }
  | { type: 'id'; value: string }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' };

const ALLOWED_FUNCTIONS: Record<string, (...args: number[]) => number> = {
  abs: (x) => Math.abs(x),
  round: (x) => Math.round(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  sqrt: (x) => Math.sqrt(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
};

function tokenizeExpression(input: string): ExprToken[] | null {
  const tokens: ExprToken[] = [];
  let i = 0;
  const s = input.trim();
  if (!s || s.length > 512) return null;

  while (i < s.length) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let end = i;
      let sawDot = false;
      while (end < s.length) {
        const c = s[end]!;
        if (c >= '0' && c <= '9') {
          end++;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          end++;
        } else {
          break;
        }
      }
      const num = Number(s.slice(i, end));
      if (!Number.isFinite(num)) return null;
      tokens.push({ type: 'num', value: num });
      i = end;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      let end = i;
      while (end < s.length && /[a-zA-Z]/.test(s[end]!)) {
        end++;
      }
      tokens.push({ type: 'id', value: s.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i++;
      continue;
    }
    return null;
  }

  return tokens;
}

export function evaluateSafeExpression(expr: string): number | null {
  const tokens = tokenizeExpression(expr);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  const peek = (): ExprToken | undefined => tokens[pos];
  const consume = (): ExprToken | undefined => tokens[pos++];

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (true) {
      const tok = peek();
      if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
        consume();
        const right = parseMulDiv();
        left = tok.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parsePow();
    while (true) {
      const tok = peek();
      if (tok?.type === 'op' && (tok.value === '*' || tok.value === '/' || tok.value === '%')) {
        consume();
        const right = parsePow();
        if (tok.value === '*') left *= right;
        else if (tok.value === '/') {
          if (right === 0) throw new Error('Division by zero');
          left /= right;
        } else {
          if (right === 0) throw new Error('Modulo by zero');
          left %= right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parsePow = (): number => {
    const base = parseUnary();
    const tok = peek();
    if (tok?.type === 'op' && tok.value === '^') {
      consume();
      const exp = parsePow();
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number => {
    const tok = peek();
    if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
      consume();
      const val = parseUnary();
      return tok.value === '-' ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = consume();
    if (!tok) throw new Error('Unexpected end of expression');
    if (tok.type === 'num') return tok.value;
    if (tok.type === 'lparen') {
      const val = parseAddSub();
      const close = consume();
      if (close?.type !== 'rparen') throw new Error('Missing closing parenthesis');
      return val;
    }
    if (tok.type === 'id') {
      const fn = ALLOWED_FUNCTIONS[tok.value];
      if (!fn) throw new Error(`Unknown function: ${tok.value}`);
      const open = consume();
      if (open?.type !== 'lparen') throw new Error('Expected function arguments');
      const args: number[] = [];
      if (peek()?.type !== 'rparen') {
        args.push(parseAddSub());
        while (peek()?.type === 'comma') {
          consume();
          args.push(parseAddSub());
        }
      }
      const close = consume();
      if (close?.type !== 'rparen') throw new Error('Missing closing parenthesis');
      if (args.length === 0) throw new Error('Function requires at least one argument');
      return fn(...args);
    }
    throw new Error('Unexpected token');
  };

  try {
    const result = parseAddSub();
    if (pos !== tokens.length || !Number.isFinite(result)) {
      return null;
    }
    return result;
  } catch {
    return null;
  }
}
