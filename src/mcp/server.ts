import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { createSystemOne, type SystemOneClient, type SystemOneClientConfig } from '../client.js';
import type { FieldSpec, SiftRequest, SnapRequest, StateInput } from '../types.js';
import type { ToolDescriptor } from '../core/workflows.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const MCP_TOOLS = [
  {
    name: 's1_snap',
    description:
      'Snap System One decision engine. Evaluates noul (yes/no), choice (categories), and score (ordered rubric) questions against a state and returns calibrated probabilities using cheap/fast models (ILMU GLM-5.3-Flash, ILMU Mini, Antigravity, Kiro, OpenAI Luna).',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description:
            'Optional preset ("ilmu-glm-flash", "ilmu-mini", "agy-hydrogen", "kiro-haiku", "kiro-qwen", "luna", "mock") or raw model ID',
        },
        state: {
          description: 'Text or JSON state to decide on',
        },
        questions: {
          type: 'object',
          description:
            'Map of question ID -> { type: "noul"|"choice"|"score", instructions?, criteria? }',
        },
        options: {
          type: 'object',
          description: 'Optional { strategy, consistencySamples, calibrationTemperature, noCache }',
        },
      },
      required: ['state', 'questions'],
    },
  },
  {
    name: 's1_sift',
    description:
      'Sift System One structured extraction, computation, estimation, and forecasting engine. Returns strictly typed fields with p_null, confidence, character spans, and deterministic arithmetic verification.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description:
            'Optional preset ("ilmu-glm-flash", "agy-hydrogen", "kiro-haiku", "luna", "mock") or raw model ID',
        },
        state: {
          description: 'Unstructured text or JSON state to sift values from',
        },
        fields: {
          type: 'object',
          description:
            'Map of field name -> typed spec ({ type: "text"|"number"|"date"|"time"|"datetime"|"duration"|"boolean"|"enum"|"object"|"list"|"compute"|"estimate"|"forecast", ... })',
        },
        reference_date: {
          type: 'string',
          description: 'Optional ISO date (YYYY-MM-DD) for relative date grounding',
        },
        options: {
          type: 'object',
          description: 'Optional { include_quantiles, parallel_fields, consistency_samples }',
        },
      },
      required: ['state', 'fields'],
    },
  },
  {
    name: 's1_prune_tools',
    description:
      'Snap-powered tool pruner. Scores a large list of candidate tools against a task state and keeps only the top-K relevant tools to shrink System 2 LLM context.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        state: { description: 'Current task or error context' },
        tools: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['name', 'description'],
          },
        },
        topK: { type: 'number', description: 'Max tools to keep (default 10)' },
        minProbability: {
          type: 'number',
          description: 'Minimum relevance probability (default 0.2)',
        },
      },
      required: ['state', 'tools'],
    },
  },
  {
    name: 's1_shrink_context',
    description:
      'Sift-powered context shrinker. Distills verbose logs, documents, or HTML into a tiny typed JSON summary with compression metrics before passing to an expensive System 2 LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        state: { description: 'Large raw logs, email, HTML, or document text' },
        fields: { type: 'object', description: 'Sift field schema describing what to extract' },
        reference_date: { type: 'string' },
        parallel_fields: { type: 'boolean' },
      },
      required: ['state', 'fields'],
    },
  },
];

/**
 * Zero-dependency stdio MCP (Model Context Protocol) JSON-RPC 2.0 server.
 * Plug directly into Antigravity, Kiro, Codex, Cursor, or OpenCode
 * so coding agents can offload routing & extraction to fast System One engines.
 */
export class SystemOneMcpServer {
  private readonly client: SystemOneClient;

  constructor(options?: { client?: SystemOneClient; clientConfig?: SystemOneClientConfig }) {
    this.client = options?.client ?? createSystemOne(options?.clientConfig);
  }

  async handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const isNotification = msg.id === undefined;

    if (msg.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'systemone',
            version: '0.2.0',
          },
        },
      };
    }

    if (msg.method === 'notifications/initialized') {
      return null;
    }

    if (msg.method === 'ping') {
      return isNotification ? null : { jsonrpc: '2.0', id: msg.id ?? null, result: {} };
    }

    if (msg.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        result: { tools: MCP_TOOLS },
      };
    }

    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        let output: unknown;
        switch (name) {
          case 's1_snap':
            output = await this.client.snap(args as unknown as SnapRequest);
            break;
          case 's1_sift':
            output = await this.client.sift(args as unknown as SiftRequest);
            break;
          case 's1_prune_tools':
            output = await this.client.pruneTools({
              state: args.state as StateInput,
              tools: args.tools as ToolDescriptor[],
              topK: typeof args.topK === 'number' ? args.topK : undefined,
              minProbability:
                typeof args.minProbability === 'number' ? args.minProbability : undefined,
              model: typeof args.model === 'string' ? args.model : undefined,
            });
            break;
          case 's1_shrink_context':
            output = await this.client.shrinkContext({
              state: args.state as StateInput,
              fields: args.fields as Record<string, FieldSpec>,
              reference_date:
                typeof args.reference_date === 'string' ? args.reference_date : undefined,
              model: typeof args.model === 'string' ? args.model : undefined,
              parallel_fields:
                typeof args.parallel_fields === 'boolean' ? args.parallel_fields : undefined,
            });
            break;
          default:
            return {
              jsonrpc: '2.0',
              id: msg.id ?? null,
              error: { code: -32601, message: `Unknown tool: ${name}` },
            };
        }

        return {
          jsonrpc: '2.0',
          id: msg.id ?? null,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id ?? null,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  }

  listen(input: Readable = process.stdin, output: Writable = process.stdout): readline.Interface {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcRequest;
        const reply = await this.handleMessage(parsed);
        if (reply) {
          output.write(`${JSON.stringify(reply)}\n`);
        }
      } catch (err) {
        const errorReply: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: err instanceof Error ? err.message : 'Parse error',
          },
        };
        output.write(`${JSON.stringify(errorReply)}\n`);
      }
    });
    return rl;
  }
}
