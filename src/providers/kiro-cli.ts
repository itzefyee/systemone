import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ProviderConfig } from '../types.js';
import {
  extractJsonObject,
  type LLMProvider,
  type StructuredJsonRequest,
  type StructuredJsonResult,
} from './types.js';

interface AcpMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: {
    update?: {
      sessionUpdate?: string;
      content?: { text?: string };
    };
  };
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Kiro Subscription CLI provider using a persistent warm ACP (Agent Client Protocol) worker:
 * `kiro-cli acp --agent-engine v2 --model <model> --effort low`
 *
 * Improvisation learned from live benchmarking:
 * - Cold `kiro-cli chat --v2 --no-interactive` took ~23-38s per call because it booted the CLI
 *   and hooks from scratch every time.
 * - Keeping ONE warm `kiro-cli acp` JSON-RPC 2.0 session pays session initialization once (~18s),
 *   then drops warm turns to ~2.3s - a ~10x speedup on Kiro subscription credits (0.05x-0.06x)!
 */
export class KiroCliProvider implements LLMProvider {
  readonly config: ProviderConfig;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private sessionId: string | null = null;
  private stdoutBuf = '';
  private stderrTail = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private activeChunks = '';
  private turnCount = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  supportsLogprobs(): boolean {
    return false;
  }

  private killWorker(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Kiro ACP worker terminated'));
    }
    this.pending.clear();
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.sessionId = null;
    this.turnCount = 0;
  }

  async prewarm(): Promise<void> {
    await this.runSerialized(async () => {
      await this.ensureSession();
    });
  }

  dispose(): void {
    this.killWorker();
  }

  private rpc(
    proc: ChildProcessWithoutNullStreams,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.killWorker();
        reject(new Error(`kiro-cli acp "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private async ensureSession(): Promise<{
    proc: ChildProcessWithoutNullStreams;
    sessionId: string;
  }> {
    const maxTurns = this.config.maxWarmTurns ?? 15;
    if (this.proc && !this.proc.killed && this.sessionId && this.turnCount < maxTurns) {
      return { proc: this.proc, sessionId: this.sessionId };
    }

    this.killWorker();

    const kiroBin = process.env.KIRO_BIN?.trim() || 'kiro-cli';
    const proc = spawn(
      kiroBin,
      [
        'acp',
        '--agent-engine',
        'v2',
        '--model',
        this.config.model,
        '--effort',
        this.config.cliEffort ?? 'low',
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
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
        let msg: AcpMessage;
        try {
          msg = JSON.parse(trimmed) as AcpMessage;
        } catch {
          continue;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(
              new Error(`kiro-cli acp error: ${msg.error.message ?? JSON.stringify(msg.error)}`),
            );
          } else {
            entry.resolve(msg.result ?? {});
          }
        } else if (msg.method === 'session/update') {
          const update = msg.params?.update;
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
            this.activeChunks += update.content.text;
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
        this.sessionId = null;
      }
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`kiro-cli acp exited unexpectedly (code=${code}): ${this.stderrTail}`),
        );
      }
    });

    proc.on('error', (err) => {
      if (this.proc === proc) {
        this.proc = null;
        this.sessionId = null;
      }
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    });

    this.proc = proc;
    const initTimeout = Math.max(this.config.timeoutMs ?? 45_000, 35_000);
    await this.rpc(proc, 'initialize', { protocolVersion: 1, clientCapabilities: {} }, 15_000);
    const sess = await this.rpc(
      proc,
      'session/new',
      { cwd: process.cwd(), mcpServers: [] },
      initTimeout,
    );
    const sessionId = String(sess.sessionId ?? '');
    if (!sessionId) {
      this.killWorker();
      throw new Error('kiro-cli acp did not return a sessionId');
    }
    this.sessionId = sessionId;
    return { proc, sessionId };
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
      const { proc, sessionId } = await this.ensureSession();
      const timeoutMs = this.config.timeoutMs ?? 45_000;

      const prompt = [
        'INDEPENDENT STATELESS REQUEST. Ignore all prior turns. Do NOT call any tools, read files, or run commands. Reply with ONLY a single raw JSON object and zero prose or markdown.',
        `SYSTEM RULES: ${req.systemPrompt}`,
        '',
        req.cachedPrefix,
        '',
        req.taskPrompt,
        '',
        'REQUIRED JSON SCHEMA:',
        JSON.stringify(req.jsonSchema),
      ].join('\n');

      this.activeChunks = '';
      await this.rpc(
        proc,
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        },
        timeoutMs,
      );

      this.turnCount++;
      const outputText = this.activeChunks;
      const data = extractJsonObject(outputText);
      const estPrompt = Math.ceil(prompt.length / 4);
      const estCompletion = Math.ceil(outputText.length / 4);

      return {
        data,
        usage: {
          prompt_tokens: estPrompt,
          completion_tokens: estCompletion,
          total_tokens: estPrompt + estCompletion,
          passes: 1,
          estimated_cost_usd: 0,
        },
      };
    });
  }
}
