import { describe, expect, it, vi } from 'vitest';
import { createSystemOne, MockProvider } from '../src/index.js';

describe('System One Agent Workflows', () => {
  it('prunes tools via Snap decisions and shrinks verbose logs via Sift', async () => {
    const provider = new MockProvider(
      { model: 'gpt-6-luna', supportsLogprobs: true },
      {
        singleTokenLogprobs: async (req) => {
          const isRelevant =
            req.questionSuffix.includes('github_get_pr') ||
            req.questionSuffix.includes('read_repo_file');
          return {
            token: isRelevant ? 'A' : 'B',
            topLogprobs: isRelevant
              ? [
                  { token: 'A', logprob: -0.05 },
                  { token: 'B', logprob: -3.2 },
                ]
              : [
                  { token: 'B', logprob: -0.05 },
                  { token: 'A', logprob: -3.2 },
                ],
            usage: { prompt_tokens: 60, completion_tokens: 1, total_tokens: 61, passes: 1 },
          };
        },
        structuredJson: async () => ({
          data: {
            fields: {
              error_code: {
                value: 409,
                source_quote: '409',
                p_null: 0.02,
                confidence: 0.97,
              },
              file: {
                value: 'src/webhook.ts',
                source_quote: 'src/webhook.ts',
                p_null: 0.02,
                confidence: 0.96,
              },
            },
          },
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, passes: 1 },
        }),
      },
    );

    const s1 = createSystemOne({ providers: { luna: provider }, model: 'luna' });

    const pruned = await s1.pruneTools({
      state: 'CI failed on PR #42 in src/webhook.ts with status 409',
      tools: [
        { name: 'github_get_pr', description: 'Get PR diff' },
        { name: 'read_repo_file', description: 'Read source file' },
        { name: 'figma_export', description: 'Export Figma icon' },
        { name: 'sendgrid_blast', description: 'Send marketing email' },
      ],
      topK: 2,
    });

    expect(pruned.selected.map((s) => s.tool.name)).toEqual(['github_get_pr', 'read_repo_file']);
    expect(pruned.droppedCount).toBe(2);

    const bigLog = `${'INFO passing test line...\n'.repeat(40)}ERROR status 409 at src/webhook.ts:12`;
    const shrunk = await s1.shrinkContext({
      state: bigLog,
      fields: {
        error_code: { type: 'number', integer: true },
        file: { type: 'text' },
      },
    });

    expect(shrunk.distilled).toEqual({ error_code: 409, file: 'src/webhook.ts' });
    expect(shrunk.compression.reduction_percent).toBeGreaterThan(90);
  });

  it('escalates to System 2 ONLY when System 1 confidence falls below threshold', async () => {
    const provider = new MockProvider(
      { model: 'gpt-6-luna', supportsLogprobs: true },
      {
        singleTokenLogprobs: async (req) => {
          const ambiguous = req.cachedPrefix.includes('ambiguous');
          return {
            token: 'A',
            topLogprobs: ambiguous
              ? [
                  { token: 'A', logprob: -0.6 },
                  { token: 'B', logprob: -0.8 },
                ]
              : [
                  { token: 'A', logprob: -0.02 },
                  { token: 'B', logprob: -4.0 },
                ],
            usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21, passes: 1 },
          };
        },
      },
    );

    const s1 = createSystemOne({ providers: { luna: provider }, model: 'luna' });
    const escalateSpy = vi.fn().mockResolvedValue('system2-verdict');

    // Confident case -> stays in System 1
    const fast = await s1.routeWithEscalation({
      state: 'Clear billing invoice issue',
      escalateBelow: 0.85,
      question: { type: 'choice', criteria: { billing: 'Billing', tech: 'Tech' } },
      onEscalate: escalateSpy,
    });
    expect(fast.escalated).toBe(false);
    expect(escalateSpy).not.toHaveBeenCalled();

    // Ambiguous case -> triggers System 2
    const escalated = await s1.routeWithEscalation({
      state: 'This is an ambiguous edge case',
      escalateBelow: 0.85,
      question: { type: 'choice', criteria: { billing: 'Billing', tech: 'Tech' } },
      onEscalate: escalateSpy,
    });
    expect(escalated.escalated).toBe(true);
    expect(escalated.escalationResult).toBe('system2-verdict');
    expect(escalateSpy).toHaveBeenCalledTimes(1);
  });
});
