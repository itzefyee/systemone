/**
 * Live evaluation harness that runs REAL model calls across available subscriptions/APIs:
 * - Antigravity CLI (`agy-hydrogen` = gemini-4-hydrogen-low, warm stream-json)
 * - Kiro CLI (`kiro-haiku` = claude-haiku-5.5 @ 0.06x, `kiro-qwen` = qwen3-coder-next @ 0.05x)
 * - ILMU API (`ilmu-glm-flash` = ilmu-glm-5.3-flash) when ILMU_API_KEY is set
 *
 * Usage:
 *   npm run eval:live -- --models agy-hydrogen,kiro-haiku,kiro-qwen
 */
import { writeFileSync } from 'node:fs';
import {
  createSystemOne,
  type ChoiceAnswer,
  type EstimateFieldAnswer,
  type ForecastFieldAnswer,
  type NoulAnswer,
  type ScalarFieldAnswer,
  type ScoreAnswer,
} from '../src/index.js';

interface EvalSummary {
  preset: string;
  model: string;
  snapColdMs: number;
  snapWarmMs: number;
  snapWarmCachedTokens: number;
  snapAccuracy: string;
  siftMs: number;
  siftAccuracy: string;
  siftNullHonesty: boolean;
  siftComputeExact: boolean;
  siftSpanGrounded: boolean;
  ciShrinkMs: number;
  ciCompressionPct: number;
  ciExtractedPr: number | null;
  errors: string[];
}

const SUPPORT_STATE =
  'URGENT: Our Stripe checkout endpoint started returning HTTP 500 errors 12 minutes ago and all customer payments are completely blocked. Need engineering on this immediately!';

const INVOICE_STATE =
  'Invoice #INV-2026-884 from Northwind Supply Co. Issued 2026-09-02. Items: Thermal Paper; Barcode Scanner. Subtotal: $1,080.00. Daily order volume over the past 5 days: 41, 44, 43, 47, 49.';

const CI_LOG = `
2026-12-03T10:11:02.114Z [runner-04] Checkout PR #4821 (branch: fix/stripe-webhook-idempotency)
2026-12-03T10:11:05.330Z [runner-04] npm ci --prefer-offline
2026-12-03T10:11:09.001Z [runner-04] Running vitest suite (148 files)...
 PASS tests/auth/session.test.ts (14 tests) 210ms
 PASS tests/orders/cart.test.ts (22 tests) 318ms
 FAIL tests/billing/stripe-webhook.test.ts > handles duplicate payment_intent.succeeded
   AssertionError: expected 409 to be 200
   at src/billing/webhook-handler.ts:142:19
   Code: if (existingEvent) return res.status(409).json({ error: 'duplicate' });
2026-12-03T10:11:18.920Z [runner-04] Test Files  1 failed | 147 passed (148)
`.trim();

async function evalPreset(preset: string): Promise<EvalSummary> {
  const s1 = createSystemOne({ model: preset, cache: { maxEntries: 0 } });
  const errors: string[] = [];
  const summary: EvalSummary = {
    preset,
    model: preset,
    snapColdMs: 0,
    snapWarmMs: 0,
    snapWarmCachedTokens: 0,
    snapAccuracy: '0/3',
    siftMs: 0,
    siftAccuracy: '0/6',
    siftNullHonesty: false,
    siftComputeExact: false,
    siftSpanGrounded: false,
    ciShrinkMs: 0,
    ciCompressionPct: 0,
    ciExtractedPr: null,
    errors,
  };

  try {
    // 1. Snap Cold Pass
    const snapCold = await s1.snap({
      state: SUPPORT_STATE,
      questions: {
        outage: { type: 'noul', instructions: 'Is a production service currently down or broken?' },
        team: {
          type: 'choice',
          instructions: 'Which team should own this ticket?',
          criteria: {
            billing: 'Invoice questions, refunds, pricing',
            engineering: 'Production outages, 500 errors, broken endpoints',
            sales: 'New enterprise quotes or demos',
          },
        },
        urgency: {
          type: 'score',
          instructions: 'How urgent is this issue?',
          criteria: ['Can wait', 'This week', 'Immediate outage'],
        },
      },
    });
    summary.model = snapCold.model;
    summary.snapColdMs = snapCold.meta.latency_ms;

    let snapHits = 0;
    const outage = snapCold.answers.outage as NoulAnswer;
    const team = snapCold.answers.team as ChoiceAnswer;
    const urgency = snapCold.answers.urgency as ScoreAnswer;
    if (outage.value === true && outage.noul >= 0.7) snapHits++;
    if (team.choice === 'engineering') snapHits++;
    if (urgency.score >= 1.5) snapHits++;
    summary.snapAccuracy = `${snapHits}/3`;

    // 2. Snap Warm Pass (same warm worker, different state to avoid LRU & measure prefix reuse)
    const snapWarm = await s1.snap({
      state: 'Hi, could you resend a PDF copy of last month invoice #1042 for our bookkeeper?',
      questions: {
        outage: { type: 'noul', instructions: 'Is a production service currently down or broken?' },
        team: {
          type: 'choice',
          instructions: 'Which team should own this ticket?',
          criteria: {
            billing: 'Invoice questions, refunds, pricing',
            engineering: 'Production outages, 500 errors, broken endpoints',
            sales: 'New enterprise quotes or demos',
          },
        },
      },
    });
    summary.snapWarmMs = snapWarm.meta.latency_ms;
    summary.snapWarmCachedTokens = snapWarm.usage.cached_tokens ?? 0;

    // 3. Sift Full Battery (extract + source_only + p_null honesty + compute + estimate + forecast)
    const siftRes = await s1.sift({
      state: INVOICE_STATE,
      fields: {
        vendor: { type: 'text', source_only: true, instructions: 'Vendor company name' },
        issued: { type: 'date', source_only: true, instructions: 'Invoice issue date' },
        subtotal: {
          type: 'number',
          decimals: 2,
          source_only: true,
          instructions: 'Subtotal in USD',
        },
        tracking_number: {
          type: 'text',
          source_only: true,
          instructions: 'Shipping tracking number if stated',
        },
        tax_8pct: {
          type: 'compute',
          decimals: 2,
          instructions: 'Compute 8% sales tax on subtotal',
        },
        next_day_orders: {
          type: 'estimate',
          min: 0,
          max: 200,
          step: 1,
          instructions: 'Expected order volume tomorrow based on recent daily volume',
        },
        three_day_forecast: {
          type: 'forecast',
          min: 0,
          max: 200,
          horizon: 3,
          interval: 'day',
          instructions: 'Forecast daily order volume for the next 3 days',
        },
      },
      options: { include_quantiles: true },
    });
    summary.siftMs = siftRes.meta.latency_ms;

    let siftHits = 0;
    const vendor = siftRes.answers.vendor as ScalarFieldAnswer<string>;
    const issued = siftRes.answers.issued as ScalarFieldAnswer<string>;
    const subtotal = siftRes.answers.subtotal as ScalarFieldAnswer<number>;
    const tracking = siftRes.answers.tracking_number as ScalarFieldAnswer<string>;
    const tax = siftRes.answers.tax_8pct as ScalarFieldAnswer<number>;
    const est = siftRes.answers.next_day_orders as EstimateFieldAnswer;
    const fc = siftRes.answers.three_day_forecast as ForecastFieldAnswer;

    if (vendor.value && vendor.value.toLowerCase().includes('northwind')) siftHits++;
    if (issued.value === '2026-09-02') siftHits++;
    if (subtotal.value === 1080) siftHits++;
    if (tracking.value === null) {
      siftHits++;
      summary.siftNullHonesty = true;
    }
    if (tax.value !== null && Math.abs(tax.value - 86.4) < 0.01) {
      siftHits++;
      summary.siftComputeExact = true;
    }
    if (est.value !== null && est.value >= 35 && est.value <= 70 && fc.steps.length === 3) {
      siftHits++;
    }
    summary.siftSpanGrounded = vendor.span !== null && issued.span !== null;
    summary.siftAccuracy = `${siftHits}/6`;

    // 4. CI Log Context Shrinking
    const shrunk = await s1.shrinkContext({
      state: CI_LOG,
      fields: {
        pr_number: { type: 'number', integer: true, source_only: true, instructions: 'PR number' },
        failing_file: {
          type: 'text',
          source_only: true,
          instructions: 'Source file with line number',
        },
        expected_code: { type: 'number', integer: true, instructions: 'Expected HTTP status' },
        actual_code: { type: 'number', integer: true, instructions: 'Actual HTTP status' },
      },
    });
    summary.ciShrinkMs = shrunk.raw.meta.latency_ms;
    summary.ciCompressionPct = shrunk.compression.reduction_percent;
    summary.ciExtractedPr =
      typeof shrunk.distilled.pr_number === 'number' ? shrunk.distilled.pr_number : null;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    s1.dispose();
  }

  return summary;
}

async function main(): Promise<void> {
  const modelsFlagIdx = process.argv.indexOf('--models');
  const rawModels =
    modelsFlagIdx !== -1 && process.argv[modelsFlagIdx + 1]
      ? process.argv[modelsFlagIdx + 1]!
      : 'agy-hydrogen,kiro-haiku';
  const presets = rawModels
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  console.log(`Running live SystemOne (Snap + Sift) eval on: ${presets.join(', ')}\n`);

  const results: EvalSummary[] = [];
  for (const preset of presets) {
    console.log(`--- Evaluating ${preset} ---`);
    const r = await evalPreset(preset);
    results.push(r);
    console.log(JSON.stringify(r, null, 2));
    console.log('');
  }

  writeFileSync(
    'benchmarks-live.json',
    JSON.stringify({ timestamp: new Date().toISOString(), results }, null, 2),
  );
  console.log('Saved live results to benchmarks-live.json');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
