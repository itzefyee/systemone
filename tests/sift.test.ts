import { describe, expect, it } from 'vitest';
import {
  createSystemOne,
  MockProvider,
  type EstimateFieldAnswer,
  type ForecastFieldAnswer,
  type ScalarFieldAnswer,
} from '../src/index.js';

describe('Sift Extraction Engine', () => {
  it('extracts grounded fields with spans, enforces source_only, verifies compute math, and clamps estimates/forecasts', async () => {
    const provider = new MockProvider(
      { model: 'ilmu-glm-5.3-flash', supportsLogprobs: false },
      {
        structuredJson: async () => ({
          data: {
            fields: {
              vendor: {
                value: 'Northwind Supply',
                source_quote: 'Northwind Supply',
                p_null: 0.02,
                confidence: 0.96,
              },
              total: {
                value: 1080,
                source_quote: '$1,080.00',
                p_null: 0.01,
                confidence: 0.98,
              },
              tracking_number: {
                value: 'TRK-999999',
                source_quote: null,
                p_null: 0.1,
                confidence: 0.85,
              },
              missing_po: {
                value: 'PO-000',
                source_quote: null,
                p_null: 0.92,
                confidence: 0.9,
              },
              tax_8pct: {
                expression: '1080 * 0.08',
                value: 86.0,
                source_quote: '$1,080.00',
                p_null: 0.05,
                confidence: 0.9,
              },
              delivery_days: {
                p10: 2,
                p50: 4,
                p90: 150,
                p_null: 0.05,
                confidence: 0.8,
              },
              demand_forecast: {
                steps: [
                  { p10: 44, p50: 48, p90: 52 },
                  { p10: 45, p50: 50, p90: 55 },
                  { p10: 47, p50: 52, p90: 120 },
                ],
                p_null: 0.05,
                confidence: 0.82,
              },
            },
          },
          usage: { prompt_tokens: 180, completion_tokens: 140, total_tokens: 320, passes: 1 },
        }),
      },
    );

    const s1 = createSystemOne({ providers: { glm: provider }, model: 'glm' });
    const state =
      'Invoice from Northwind Supply. Issued 2026-09-02. Total: $1,080.00. Daily demand: 41, 45, 47.';

    const res = await s1.sift({
      state,
      fields: {
        vendor: { type: 'text', source_only: true },
        total: { type: 'number', decimals: 2, source_only: true },
        tracking_number: { type: 'text', source_only: true },
        missing_po: { type: 'text' },
        tax_8pct: { type: 'compute', decimals: 2, instructions: '8% sales tax on total' },
        delivery_days: { type: 'estimate', min: 1, max: 30, step: 1 },
        demand_forecast: { type: 'forecast', min: 0, max: 100, horizon: 3, interval: 'day' },
      },
      options: { include_quantiles: true, return_state_text: true },
    });

    const vendor = res.answers.vendor as ScalarFieldAnswer<string>;
    expect(vendor.value).toBe('Northwind Supply');
    expect(vendor.valid).toBe(true);
    expect(vendor.span).not.toBeNull();
    expect(state.slice(vendor.span![0], vendor.span![1])).toBe('Northwind Supply');

    const total = res.answers.total as ScalarFieldAnswer<number>;
    expect(total.value).toBe(1080);
    expect(total.grounded).toBe(true);

    const tracking = res.answers.tracking_number as ScalarFieldAnswer<string>;
    expect(tracking.value).toBeNull();
    expect(tracking.guess).toBe('TRK-999999');
    expect(tracking.valid).toBe(false);
    expect(tracking.grounded).toBe(false);
    expect(tracking.p_null).toBeGreaterThanOrEqual(0.9);

    const missingPo = res.answers.missing_po as ScalarFieldAnswer<string>;
    expect(missingPo.value).toBeNull();
    expect(missingPo.guess).toBe('PO-000');

    const tax = res.answers.tax_8pct as ScalarFieldAnswer<number>;
    expect(tax.value).toBe(86.4);
    expect(tax.expression).toBe('1080 * 0.08');
    expect(tax.valid).toBe(true);

    const est = res.answers.delivery_days as EstimateFieldAnswer;
    expect(est.value).toBe(4);
    expect(est.interval_80).toEqual([2, 30]);
    expect(est.quantiles?.p50).toBe(4);

    const fc = res.answers.demand_forecast as ForecastFieldAnswer;
    expect(fc.value).toEqual([48, 50, 52]);
    expect(fc.steps[2]!.interval_80).toEqual([47, 100]);
    expect(res.state_text).toBe(state);
  });

  it('supports parallel_fields isolation and multi-sample self-consistency confidence', async () => {
    let calls = 0;
    const provider = new MockProvider(
      { model: 'ilmu-glm-5.3-flash', supportsLogprobs: false },
      {
        structuredJson: async (req) => {
          calls++;
          const isVendor = req.schemaName.includes('vendor');
          if (isVendor) {
            const val = calls % 3 === 0 ? 'Acme LLC' : 'Acme';
            return {
              data: {
                fields: {
                  vendor: { value: val, source_quote: 'Acme', p_null: 0.05, confidence: 0.95 },
                },
              },
              usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55, passes: 1 },
            };
          }
          return {
            data: {
              fields: {
                total: { value: 50, source_quote: '$50', p_null: 0.05, confidence: 0.95 },
              },
            },
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55, passes: 1 },
          };
        },
      },
    );

    const s1 = createSystemOne({ providers: { glm: provider }, model: 'glm' });
    const res = await s1.sift({
      state: 'Receipt from Acme for $50.',
      fields: {
        vendor: { type: 'text' },
        total: { type: 'number' },
      },
      options: { parallel_fields: true, consistency_samples: 3 },
    });

    expect(calls).toBe(6);
    expect(res.usage.passes).toBe(6);
    expect(res.meta.parallel_fields).toBe(true);
    expect(res.meta.consistency_samples).toBe(3);

    const total = res.answers.total as ScalarFieldAnswer<number>;
    expect(total.value).toBe(50);
    expect(total.confidence).toBe(1);
  });
});
