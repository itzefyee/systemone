import { describe, expect, it } from 'vitest';
import { createSystemOne, SystemOneMcpServer } from '../src/index.js';

describe('MCP Stdio Server', () => {
  it('handles initialize, tools/list, and tools/call for s1_snap and s1_sift', async () => {
    const client = createSystemOne({ model: 'mock' });
    const mcp = new SystemOneMcpServer({ client });

    const init = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    expect(init?.result).toMatchObject({
      serverInfo: { name: 'systemone' },
    });

    const listed = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    const tools = (listed?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      's1_snap',
      's1_sift',
      's1_prune_tools',
      's1_shrink_context',
    ]);

    const snapCall = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 's1_snap',
        arguments: {
          state: 'Stripe billing invoice failed',
          questions: {
            dept: {
              type: 'choice',
              criteria: { billing: 'Stripe invoice', devops: 'Kubernetes docker' },
            },
          },
        },
      },
    });
    const text = (snapCall?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const parsed = JSON.parse(text) as { answers: { dept: { choice: string } } };
    expect(parsed.answers.dept.choice).toBe('billing');

    const siftCall = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 's1_sift',
        arguments: {
          state: 'Issued 2026-10-01. Total: $42.50',
          fields: {
            issued: { type: 'date' },
            total: { type: 'number', decimals: 2 },
          },
        },
      },
    });
    const exText = (siftCall?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const exParsed = JSON.parse(exText) as {
      answers: { issued: { value: string }; total: { value: number } };
    };
    expect(exParsed.answers.issued.value).toBe('2026-10-01');
    expect(exParsed.answers.total.value).toBe(42.5);
  });
});
