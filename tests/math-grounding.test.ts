import { describe, expect, it } from 'vitest';
import {
  aggregateOptionLogprobs,
  clampToGrid,
  computeECE,
  evaluateSafeExpression,
  findUniqueSpan,
  fitTemperature,
  isDateInSource,
  isNumberInSource,
  logSumExp,
  normalizeIsoDate,
  normalizeIsoTime,
  normalizeWeights,
  softmaxWithTemperature,
  verifyGrounding,
} from '../src/index.js';

describe('math & calibration utilities', () => {
  it('computes numerically stable logSumExp and temperature-scaled softmax', () => {
    expect(logSumExp([-1000, -1000])).toBeCloseTo(-1000 + Math.log(2), 6);

    const sharp = softmaxWithTemperature([2.0, 0.0], 0.5);
    const soft = softmaxWithTemperature([2.0, 0.0], 2.0);
    expect(sharp[0]! + sharp[1]!).toBeCloseTo(1.0, 6);
    expect(soft[0]! + soft[1]!).toBeCloseTo(1.0, 6);
    expect(sharp[0]!).toBeGreaterThan(soft[0]!);
    expect(soft[0]!).toBeGreaterThan(0.5);
  });

  it('aggregates BPE case and leading-whitespace token variants in logprobs', () => {
    const top = [
      { token: ' A', logprob: -0.7 },
      { token: 'a', logprob: -1.4 },
      { token: 'B', logprob: -1.1 },
    ];
    const agg = aggregateOptionLogprobs(top, ['A', 'B']);
    expect(agg[0]!).toBeCloseTo(logSumExp([-0.7, -1.4]), 6);
    expect(agg[1]!).toBeCloseTo(-1.1, 6);
  });

  it('fits softmax temperature T to reduce NLL and ECE on overconfident logits', () => {
    // Overconfident logits: high logit gap (+5 vs 0) but only 70% accurate
    const samples = Array.from({ length: 100 }, (_, i) => ({
      logits: [5.0, 0.0],
      correctIndex: i < 70 ? 0 : 1,
    }));
    const fitted = fitTemperature(samples);
    expect(fitted.temperature).toBeGreaterThan(2.0);
    expect(fitted.calibratedNLL).toBeLessThan(fitted.rawNLL);
    expect(fitted.calibratedECE).toBeLessThan(fitted.rawECE);

    const eceRes = computeECE([0.99, 0.99, 0.99, 0.99], [true, true, false, false]);
    expect(eceRes.ece).toBeGreaterThan(0.45);
  });

  it('normalizes raw model weights safely', () => {
    const probs = normalizeWeights([80, 20, 0]);
    expect(probs[0]).toBeCloseTo(0.8, 5);
    expect(probs[1]).toBeCloseTo(0.2, 5);
    expect(probs[2]).toBe(0);
    // All-zero fallback becomes uniform
    expect(normalizeWeights([0, 0])).toEqual([0.5, 0.5]);
  });

  it('evaluates safe arithmetic expressions deterministically and rejects unsafe input', () => {
    expect(evaluateSafeExpression('1250 * 0.08 + 100')).toBeCloseTo(200, 6);
    expect(evaluateSafeExpression('(40 - 10) / 4')).toBeCloseTo(7.5, 6);
    expect(evaluateSafeExpression('2 ^ 10')).toBe(1024);
    expect(evaluateSafeExpression('round(max(3.2, 4.7) * 2)')).toBe(9);
    expect(evaluateSafeExpression('1 / 0')).toBeNull();
    expect(evaluateSafeExpression('process.exit(1)')).toBeNull();
    expect(evaluateSafeExpression('1 + "hack"')).toBeNull();
  });

  it('clamps and snaps numeric estimates onto a step grid', () => {
    expect(clampToGrid(120, 0, 100, 5)).toBe(100);
    expect(clampToGrid(43.2, 0, 100, 5)).toBe(45);
    expect(clampToGrid(-10, 0, 100, 0.5)).toBe(0);
  });
});

describe('grounding & normalization utilities', () => {
  it('finds unique character spans and returns null on ambiguous duplicates', () => {
    const text = 'Invoice from Northwind Supply. Total: $1,080.00. Item: Pens. Item: Paper.';
    const span = findUniqueSpan(text, 'Northwind Supply');
    expect(span).not.toBeNull();
    expect(text.slice(span![0], span![1])).toBe('Northwind Supply');
    // "Item:" appears twice -> ambiguous -> null (matches Sift grounding spec)
    expect(findUniqueSpan(text, 'Item:')).toBeNull();
  });

  it('verifies numbers and dates in multiple literal formats', () => {
    const text = 'Issued September 2, 2026. Subtotal $1,080.00.';
    expect(isNumberInSource(text, 1080)).toBe(true);
    expect(isNumberInSource(text, 9999)).toBe(false);
    expect(isDateInSource(text, '2026-09-02')).toBe(true);
    expect(isDateInSource(text, '2026-10-02')).toBe(false);
  });

  it('verifies grounding and normalizes ISO dates and times', () => {
    const state = 'Merchant: Acme Corp. Total: $42.50';
    const ok = verifyGrounding(state, 42.5, 'number', '$42.50');
    expect(ok.grounded).toBe(true);
    expect(ok.span).not.toBeNull();

    const hallucinated = verifyGrounding(state, 'Fake Vendor', 'text', null);
    expect(hallucinated.grounded).toBe(false);

    expect(normalizeIsoDate('2026-09-02')).toBe('2026-09-02');
    expect(normalizeIsoTime('9:05')).toBe('09:05');
    expect(normalizeIsoTime('25:00')).toBeNull();
  });
});
