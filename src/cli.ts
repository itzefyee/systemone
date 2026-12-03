#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSystemOne } from './client.js';
import { MODEL_PRESETS, detectDefaultPreset } from './presets.js';
import { createSystemOneHttpServer } from './server/http.js';
import { SystemOneMcpServer } from './mcp/server.js';
import type { DecisionQuestion, FieldSpec } from './types.js';

function parseFlags(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function loadJsonArg(raw: string | boolean | undefined, label: string): unknown {
  if (typeof raw !== 'string') {
    throw new Error(`Missing required flag --${label}`);
  }
  if (raw.startsWith('@')) {
    return JSON.parse(readFileSync(raw.slice(1), 'utf8'));
  }
  return JSON.parse(raw);
}

async function resolveState(flags: Record<string, string | boolean>): Promise<string> {
  if (typeof flags.state === 'string') {
    if (flags.state.startsWith('@')) {
      return readFileSync(flags.state.slice(1), 'utf8');
    }
    return flags.state;
  }
  const piped = await readStdin();
  if (!piped.trim()) {
    throw new Error('Provide --state "..." (or @file.txt) or pipe input via stdin.');
  }
  return piped;
}

function printHelp(): void {
  console.log(`systemone - Fast, cheap Snap (decision) + Sift (extraction) System One tooling

Usage:
  systemone presets
  systemone connect
  systemone snap --state "<text|@file>" --questions '<json|@file>' [--model agy-hydrogen|kiro-haiku|ilmu-glm-flash|luna|mock] [--strategy logprobs|structured|consistency]
  systemone sift --state "<text|@file>" --fields '<json|@file>' [--model agy-hydrogen|kiro-haiku|ilmu-glm-flash|luna|mock] [--parallel] [--quantiles]
  systemone serve [--port 3000] [--host 127.0.0.1] [--model agy-hydrogen] [--snap-model kiro-haiku] [--sift-model agy-hydrogen] [--prewarm]
  systemone mcp [--model agy-hydrogen] [--snap-model kiro-haiku] [--sift-model agy-hydrogen]
`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'connect') {
    const cliPath = fileURLToPath(import.meta.url).replace(/\\/g, '/');
    console.log(`=== SystemOne Subscription-First Workflow Connectors ===

1) Shared Local Warm Daemon (recommended for Desktop apps / VS Code extensions / scripts):
   Keeps ONE warm Kiro ACP + Antigravity stream-json worker + LRU cache alive across all callers:
   systemone serve --port 3000 --snap-model kiro-haiku --sift-model agy-hydrogen --prewarm

2) MCP Server (Antigravity / Kiro / VS Code / Cursor / Claude Code / Codex / OpenCode):
   If installed globally (npm i -g):
{
  "mcpServers": {
    "systemone": {
      "command": "systemone",
      "args": ["mcp", "--snap-model", "kiro-haiku", "--sift-model", "agy-hydrogen"]
    }
  }
}

   Or pointing directly at this installation:
{
  "mcpServers": {
    "systemone": {
      "command": "node",
      "args": ["${cliPath}", "mcp", "--snap-model", "kiro-haiku", "--sift-model", "agy-hydrogen"]
    }
  }
}

3) Optional External API Override (ILMU Sovereign AI GLM-5.3-Flash):
   Set ILMU_API_KEY and pass --model ilmu-glm-flash (or SYSTEMONE_PREFER_API=1).
`);
    return;
  }

  if (command === 'presets') {
    const active = detectDefaultPreset();
    console.log(`Active auto-detected preset: ${active}\n`);
    for (const preset of Object.values(MODEL_PRESETS)) {
      const cfg = preset.config();
      const authStatus =
        cfg.kind === 'mock'
          ? 'offline'
          : cfg.kind === 'agy-cli' || cfg.kind === 'kiro-cli'
            ? 'cli-sub'
            : cfg.apiKey
              ? 'key-set'
              : 'no-key';
      console.log(
        `- ${preset.id.padEnd(15)} | ${cfg.model.padEnd(22)} | ${authStatus.padEnd(8)} | ${preset.description}`,
      );
    }
    return;
  }

  const client = createSystemOne({
    model: typeof flags.model === 'string' ? flags.model : undefined,
    snapModel: typeof flags['snap-model'] === 'string' ? flags['snap-model'] : undefined,
    siftModel: typeof flags['sift-model'] === 'string' ? flags['sift-model'] : undefined,
  });

  try {
    if (command === 'snap' || command === 'decide') {
      const state = await resolveState(flags);
      const questions = loadJsonArg(flags.questions, 'questions') as Record<
        string,
        DecisionQuestion
      >;
      const strategy =
        typeof flags.strategy === 'string'
          ? (flags.strategy as 'logprobs' | 'structured' | 'consistency')
          : undefined;
      const result = await client.snap({
        state,
        questions,
        options: {
          strategy,
          consistencySamples: typeof flags.samples === 'string' ? Number(flags.samples) : undefined,
        },
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (command === 'sift' || command === 'extract') {
      const state = await resolveState(flags);
      const fields = loadJsonArg(flags.fields, 'fields') as Record<string, FieldSpec>;
      const result = await client.sift({
        state,
        fields,
        reference_date:
          typeof flags['reference-date'] === 'string' ? flags['reference-date'] : undefined,
        options: {
          parallel_fields: Boolean(flags.parallel),
          include_quantiles: Boolean(flags.quantiles),
          consistency_samples:
            typeof flags.samples === 'string' ? Number(flags.samples) : undefined,
        },
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (command === 'serve') {
      const port = typeof flags.port === 'string' ? Number(flags.port) : 3000;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const apiKey =
        typeof flags['api-key'] === 'string' ? flags['api-key'] : process.env.SYSTEMONE_SERVER_KEY;
      const server = createSystemOneHttpServer({
        client,
        clientConfig: {
          model: typeof flags.model === 'string' ? flags.model : undefined,
          snapModel: typeof flags['snap-model'] === 'string' ? flags['snap-model'] : undefined,
          siftModel: typeof flags['sift-model'] === 'string' ? flags['sift-model'] : undefined,
        },
        apiKey,
      });

      const shutdown = () => {
        client.dispose();
        server.close(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      server.listen(port, host, () => {
        console.log(`SystemOne Workbench & API listening on http://${host}:${port}`);
        console.log(`  GET  /                      (Interactive Snap + Sift Workbench UI)`);
        console.log(`  POST /v1/systemone          (Unified Snap / Sift drop-in)`);
        console.log(`  POST /v1/snap               (Snap decisions)`);
        console.log(
          `  POST /v1/sift               (Sift extraction / compute / estimate / forecast)`,
        );
        console.log(`  POST /v1/prune-tools | /v1/shrink`);
        console.log(`  GET  /v1/models | /v1/benchmarks | /health`);
        if (flags.prewarm) {
          console.log('Pre-warming persistent subscription CLI workers in background...');
          client
            .prewarm()
            .then(() => console.log('Warm workers ready.'))
            .catch((e) => console.warn('Pre-warm warning:', e instanceof Error ? e.message : e));
        }
      });
      return;
    }

    if (command === 'mcp') {
      const mcp = new SystemOneMcpServer({ client });
      const shutdown = () => {
        client.dispose();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      mcp.listen();
      return;
    }

    throw new Error(`Unknown command: ${command}`);
  } finally {
    if (command !== 'serve' && command !== 'mcp') {
      client.dispose();
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
