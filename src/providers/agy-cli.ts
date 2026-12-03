import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ProviderConfig } from '../types.js';
import {
  extractJsonObject,
  type LLMProvider,
  type StructuredJsonRequest,
  type StructuredJsonResult,
} from './types.js';

interface AgyStreamEvent {
  event?: string;
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      thinking_tokens?: number;
      cache_read_tokens?: number;
      total_tokens?: number;
    };
  };
}

interface PendingTurn {
  resolve: (ev: NonNullable<AgyStreamEvent['result']>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Antigravity Subscription CLI provider (`agy`) using a persistent warm `stream-json` worker.
 *
 * Key improvisations learned from live benchmarks:
 * 1. Keeping ONE warm `agy --input-format stream-json --output-format stream-json` process alive
 *    removes ~2.1s cold process boot overhead and unlocks ~74%+ `cache_read_tokens` on turn 2+.
 * 2. Auto-recycles the warm worker after `maxWarmTurns` (default 12) so accumulated conversation
 *    history stays compact and stateless requests don't bleed into one another.
 * 3. Uses `--disable-slash-commands --effort low` and explicitly forbids tool invocation so the
 *    agent returns raw JSON in a single turn.
 */
export class AgyCliProvider implements LLMProvider {
  readonly config: ProviderConfig;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private stderrTail = '';
  private pending: PendingTurn | null = null;
  private turnCount = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  supportsLogprobs(): boolean {
    return false;
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    const maxTurns = this.config.maxWarmTurns ?? 12;
    if (this.proc && !this.proc.killed && this.turnCount < maxTurns) {
      return this.proc;
    }

    this.killWorker();

    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      this.config.model,
      '--effort',
      this.config.cliEffort ?? 'low',
      '--disable-slash-commands',
    ];

    const agyBin = process.env.AGY_BIN?.trim() || 'agy';
    const proc = spawn(agyBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    proc.unref();

    this.stdoutBuf = '';
    this.stderrTail = '';
    this.turnCount = 0;

    proc.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: AgyStreamEvent;
        try {
          parsed = JSON.parse(trimmed) as AgyStreamEvent;
        } catch {
          continue;
        }
        if (parsed.event === 'result' && parsed.result && this.pending) {
          const cur = this.pending;
          this.pending = null;
          clearTimeout(cur.timer);
          if (parsed.result.status === 'ERROR' || parsed.result.error) {
            cur.reject(new Error(`agy error: ${parsed.result.error ?? 'unknown error'}`));
          } else {
            cur.resolve(parsed.result);
          }
        }
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-600);
    });

    proc.on('close', (code) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      if (this.pending) {
        const cur = this.pending;
        this.pending = null;
        clearTimeout(cur.timer);
        cur.reject(new Error(`agy worker exited unexpectedly (code=${code}): ${this.stderrTail}`));
      }
    });

    proc.on('error', (err) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      if (this.pending) {
        const cur = this.pending;
        this.pending = null;
        clearTimeout(cur.timer);
        cur.reject(err);
      }
    });

    this.proc = proc;
    return proc;
  }

  private killWorker(): void {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.turnCount = 0;
  }

  async prewarm(): Promise<void> {
    await this.runSerialized(async () => {
      this.ensureWorker();
    });
  }

  dispose(): void {
    this.killWorker();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async structuredJson(req: StructuredJsonRequest): Promise<StructuredJsonResult> {
    return this.runSerialized(async () => {
      const proc = this.ensureWorker();
      const timeoutMs = this.config.timeoutMs ?? 30_000;

      const prompt = [
        'INDEPENDENT STATELESS REQUEST. Ignore all prior turns. Do NOT call any tools. Do NOT write prose or markdown.',
        `SYSTEM RULES: ${req.systemPrompt}`,
        '',
        req.cachedPrefix,
        '',
        req.taskPrompt,
        '',
        'REQUIRED JSON SCHEMA (reply with ONLY one raw JSON object conforming strictly to this schema):',
        JSON.stringify(req.jsonSchema),
      ].join('\n');

      const result = await new Promise<NonNullable<AgyStreamEvent['result']>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending = null;
          this.killWorker();
          reject(new Error(`agy timed out after ${timeoutMs}ms (${this.config.model})`));
        }, timeoutMs);

        this.pending = { resolve, reject, timer };
        proc.stdin.write(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
      });

      this.turnCount++;
      const data = extractJsonObject(result.response ?? '');
      const u = result.usage;

      return {
        data,
        usage: {
          prompt_tokens: u?.input_tokens ?? 0,
          completion_tokens: u?.output_tokens ?? 0,
          total_tokens: u?.total_tokens ?? (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0),
          ...(u?.cache_read_tokens ? { cached_tokens: u.cache_read_tokens } : {}),
          ...(u?.thinking_tokens ? { thinking_tokens: u.thinking_tokens } : {}),
          passes: 1,
          estimated_cost_usd: 0,
        },
      };
    });
  }
}
