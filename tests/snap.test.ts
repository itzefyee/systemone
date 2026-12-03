import { describe, expect, it, vi } from 'vitest';
import {
  createSystemOne,
  MockProvider,
  type ChoiceAnswer,
  type NoulAnswer,
  type ScoreAnswer,
} from '../src/index.js';

describe('Snap Decision Engine', () => {
  it('evaluates noul, choice, and score questions via single-token logprobs pass', async () => {
    const calls: string[] = [];
    const provider = new MockProvider(
      { model: 'gpt-6-luna', supportsLogprobs: true },
      {
        singleTokenLogprobs: async (req) => {
          calls.push(req.questionSuffix);
          if (req.questionSuffix.includes('service down')) {
            return {
              token: 'A',
              topLogprobs: [
                { token: ' A', logprob: -0.05 },
                { token: 'B', logprob: -3.0 },
              ],
              usage: { prompt_tokens: 50, completion_tokens: 1, total_tokens: 51, passes: 1 },
            };
          }
          if (req.questionSuffix.includes('Which team')) {
            return {
              token: 'B',
              topLogprobs: [
                { token: 'B', logprob: -0.1 },
                { token: 'A', logprob: -2.4 },
              ],
              usage: { prompt_tokens: 50, completion_tokens: 1, total_tokens: 51, passes: 1 },
            };
          }
          return {
            token: '2',
            topLogprobs: [
              { token: '2', logprob: -0.2 },
              { token: '1', logprob: -1.8 },
              { token: '0', logprob: -4.0 },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 1, total_tokens: 51, passes: 1 },
          };
        },
      },
    );

    const s1 = createSystemOne({ providers: { luna: provider }, model: 'luna' });
    const res = await s1.snap({
      state: 'Our checkout started returning 500 errors and orders are blocked.',
      questions: {
        outage: { type: 'noul', instructions: 'Is a service down?' },
        department: {
          type: 'choice',
          instructions: 'Which team should handle the message?',
          criteria: {
            billing: 'Payments or invoices',
            technical: 'Bugs or outages',
          },
        },
        urgency: {
          type: 'score',
          instructions: 'How urgent is this?',
          criteria: ['Can wait', 'This week', 'Today'],
        },
      },
    });

    expect(calls).toHaveLength(3);
    expect(res.meta.strategy).toBe('logprobs');
    expect(res.meta.cached).toBe(false);
    expect(res.usage.passes).toBe(3);
    expect(res.usage.completion_tokens).toBe(3);

    const outage = res.answers.outage as NoulAnswer;
    expect(outage.type).toBe('noul');
    expect(outage.value).toBe(true);
    expect(outage.noul).toBeGreaterThan(0.9);

    const dept = res.answers.department as ChoiceAnswer;
    expect(dept.type).toBe('choice');
    expect(dept.choice).toBe('technical');
    expect(dept.probabilities.technical! + dept.probabilities.billing!).toBeCloseTo(1.0, 5);

    const urgency = res.answers.urgency as ScoreAnswer;
    expect(urgency.type).toBe('score');
    expect(urgency.score).toBeGreaterThan(1.6);
    expect(urgency.legend).toEqual({ '0': 'Can wait', '1': 'This week', '2': 'Today' });

    const cached = await s1.snap({
      state: 'Our checkout started returning 500 errors and orders are blocked.',
      questions: {
        outage: { type: 'noul', instructions: 'Is a service down?' },
        department: {
          type: 'choice',
          instructions: 'Which team should handle the message?',
          criteria: {
            billing: 'Payments or invoices',
            technical: 'Bugs or outages',
          },
        },
        urgency: {
          type: 'score',
          instructions: 'How urgent is this?',
          criteria: ['Can wait', 'This week', 'Today'],
        },
      },
    });
    expect(cached.meta.cached).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('falls back cleanly to batched structured pass on non-logprob models and supports self-consistency', async () => {
    let callCount = 0;
    const provider = new MockProvider(
      { model: 'ilmu-glm-5.3-flash', supportsLogprobs: false },
      {
        structuredJson: async () => {
          callCount++;
          const billingWeight = callCount === 3 ? 35 : 80;
          const techWeight = callCount === 3 ? 65 : 20;
          return {
            data: {
              answers: {
                team: { billing: billingWeight, technical: techWeight },
              },
            },
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, passes: 1 },
          };
        },
      },
    );

    const s1 = createSystemOne({ providers: { glm: provider }, model: 'glm' });

    const fast = await s1.snap({
      state: 'I was double charged on my invoice.',
      questions: {
        team: {
          type: 'choice',
          criteria: { billing: 'Billing issues', technical: 'Bugs' },
        },
      },
    });
    expect(fast.meta.strategy).toBe('structured');
    expect(callCount).toBe(1);
    expect((fast.answers.team as ChoiceAnswer).choice).toBe('billing');

    callCount = 0;
    const consistent = await s1.snap({
      state: 'I was double charged on my invoice.',
      questions: {
        team: {
          type: 'choice',
          criteria: { billing: 'Billing issues', technical: 'Bugs' },
        },
      },
      options: { strategy: 'consistency', consistencySamples: 3, noCache: true },
    });
    expect(consistent.meta.strategy).toBe('consistency');
    expect(callCount).toBe(3);
    const ans = consistent.answers.team as ChoiceAnswer;
    expect(ans.choice).toBe('billing');
    expect(ans.confidence).toBeGreaterThan(0.55);
    expect(ans.confidence).toBeLessThan(0.8);
  });

  it('auto-downgrades from logprobs to structured when endpoint rejects logprobs at runtime', async () => {
    const structuredSpy = vi.fn().mockResolvedValue({
      data: { answers: { urgent: { true: 90, false: 10 } } },
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, passes: 1 },
    });

    const provider = new MockProvider(
      { model: 'ilmu-mini-v3.3', supportsLogprobs: true },
      {
        singleTokenLogprobs: async () => {
          throw new Error('LOGPROBS_UNSUPPORTED');
        },
        structuredJson: structuredSpy,
      },
    );

    const s1 = createSystemOne({ providers: { mini: provider }, model: 'mini' });
    const res = await s1.snap({
      state: 'Production database is down!',
      questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
    });

    expect(res.meta.strategy).toBe('structured');
    expect(structuredSpy).toHaveBeenCalledTimes(1);
    expect((res.answers.urgent as NoulAnswer).value).toBe(true);
  });
});
