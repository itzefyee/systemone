/**
 * End-to-end CI Build Triage workflow using Snap (decisions) + Sift (extraction):
 * 1. Prune 20 agent tools down to the top relevant ones (Snap).
 * 2. Shrink a verbose CI failure log into tiny typed JSON (Sift).
 * 3. Route severity with confidence-gated System 1 -> System 2 escalation.
 *
 * Run offline (mock):         npm run demo
 * Run on Antigravity sub:     npm run demo -- --model agy-hydrogen
 * Run on Kiro sub:            npm run demo -- --model kiro-haiku
 * Run on ILMU GLM-5.3-Flash:  ILMU_API_KEY=... npm run demo -- --model ilmu-glm-flash
 */
import { createSystemOne, detectDefaultPreset, type ToolDescriptor } from '../src/index.js';

const CI_LOG = `
2026-12-03T10:11:02.114Z [runner-04] Checkout PR #4821 (branch: fix/stripe-webhook-idempotency)
2026-12-03T10:11:05.330Z [runner-04] npm ci --prefer-offline
added 842 packages in 3.1s
2026-12-03T10:11:09.001Z [runner-04] Running vitest suite (148 files)...
 PASS tests/auth/session.test.ts (14 tests) 210ms
 PASS tests/orders/cart.test.ts (22 tests) 318ms
 PASS tests/inventory/stock.test.ts (19 tests) 195ms
 FAIL tests/billing/stripe-webhook.test.ts > handles duplicate payment_intent.succeeded
   AssertionError: expected 409 to be 200
   at src/billing/webhook-handler.ts:142:19
   Code: if (existingEvent) return res.status(409).json({ error: 'duplicate' });
   Expected idempotent retry to return 200 OK instead of 409 Conflict.
2026-12-03T10:11:18.920Z [runner-04] Test Files  1 failed | 147 passed (148)
2026-12-03T10:11:18.921Z [runner-04] Duration  9.92s
2026-12-03T10:11:18.930Z [runner-04] Process completed with exit code 1.
`.trim();

const TOOLS: ToolDescriptor[] = [
  { name: 'github_get_pr', description: 'Fetch pull request diff and metadata by PR number' },
  { name: 'github_post_comment', description: 'Post a review comment on a pull request' },
  { name: 'read_repo_file', description: 'Read a source file at a specific line range' },
  { name: 'run_vitest_file', description: 'Run a single vitest test file locally' },
  { name: 'stripe_list_webhooks', description: 'Inspect Stripe webhook delivery logs' },
  { name: 'git_blame_line', description: 'Inspect git blame history for a source file line' },
  { name: 'slack_send_dm', description: 'Send a Slack direct message' },
  { name: 'jira_create_epic', description: 'Create a new Jira epic' },
  { name: 'aws_scale_ecs', description: 'Scale an AWS ECS service' },
  { name: 'cdn_purge_cache', description: 'Purge CDN edge cache' },
  { name: 'postgres_vacuum', description: 'Run VACUUM ANALYZE on PostgreSQL' },
  { name: 'figma_export_svg', description: 'Export an icon from Figma' },
  { name: 'sendgrid_send_campaign', description: 'Send a marketing email campaign' },
  { name: 'datadog_mute_monitor', description: 'Mute a Datadog alert monitor' },
  { name: 'kubernetes_drain_node', description: 'Drain pods from a Kubernetes node' },
  { name: 's3_upload_backup', description: 'Upload database dump to S3' },
  { name: 'dns_update_txt', description: 'Update DNS TXT verification record' },
  { name: 'okta_reset_mfa', description: 'Reset MFA device for an employee' },
  { name: 'zendesk_merge_ticket', description: 'Merge two Zendesk support tickets' },
  { name: 'notion_create_wiki', description: 'Create a new Notion documentation page' },
];

async function run(): Promise<void> {
  const modelFlagIdx = process.argv.indexOf('--model');
  const cliModel = modelFlagIdx !== -1 ? process.argv[modelFlagIdx + 1] : undefined;
  const preset = cliModel ?? process.env.SYSTEMONE_DEFAULT_MODEL ?? 'mock';
  const autoDetected = detectDefaultPreset();
  console.log(
    `=== SystemOne CI Triage Demo (running: ${preset} | env auto-detect: ${autoDetected}) ===\n`,
  );

  const s1 = createSystemOne({ model: preset });

  try {
    const pruned = await s1.pruneTools({
      state: CI_LOG,
      tools: TOOLS,
      topK: 6,
      minProbability: 0.1,
    });

    console.log(
      `1) Snap Tool Pruning: ${pruned.originalCount} -> ${pruned.selected.length} tools (${pruned.latency_ms}ms)`,
    );
    for (const item of pruned.selected) {
      console.log(`   - ${item.tool.name.padEnd(24)} p=${item.probability.toFixed(3)}`);
    }

    const shrunk = await s1.shrinkContext({
      state: CI_LOG,
      fields: {
        pr_number: {
          type: 'number',
          integer: true,
          source_only: true,
          instructions: 'Pull request number',
        },
        failing_test_file: {
          type: 'text',
          source_only: true,
          instructions: 'Path to failing test file',
        },
        source_file_line: {
          type: 'text',
          source_only: true,
          instructions: 'Source file and line of failure',
        },
        expected_status: {
          type: 'number',
          integer: true,
          instructions: 'Expected HTTP status code',
        },
        actual_status: { type: 'number', integer: true, instructions: 'Actual HTTP status code' },
        failed_count: {
          type: 'number',
          integer: true,
          instructions: 'Number of failed test files',
        },
      },
    });

    console.log(
      `\n2) Sift Context Shrinking: ${shrunk.compression.input_chars} -> ${shrunk.compression.output_chars} chars (${shrunk.compression.reduction_percent}% smaller)`,
    );
    console.log(
      '   Distilled payload for System 2 LLM:',
      JSON.stringify(shrunk.distilled, null, 2),
    );

    const routed = await s1.routeWithEscalation({
      state: CI_LOG,
      escalateBelow: 0.85,
      question: {
        type: 'choice',
        instructions: 'Which engineering team owns this CI failure?',
        criteria: {
          billing: 'Payments, Stripe webhooks, invoices, or checkout',
          auth: 'Login, sessions, OAuth, or permissions',
          infra: 'CI runner, Docker, Kubernetes, or deployment failures',
        },
      },
      onEscalate: async ({ confidence }) => ({
        note: `Escalated to System 2 LLM because System 1 confidence was ${confidence.toFixed(3)} (< 0.85)`,
      }),
    });

    console.log('\n3) System 1 -> System 2 Confidence-Gated Routing:');
    console.log(
      JSON.stringify(
        {
          escalated: routed.escalated,
          confidence: routed.confidence,
          system1: routed.system1,
          escalationResult: routed.escalationResult,
        },
        null,
        2,
      ),
    );
  } finally {
    s1.dispose();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
