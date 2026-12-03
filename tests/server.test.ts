import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createSystemOne, createSystemOneHttpServer } from '../src/index.js';

describe('HTTP Server & Workbench UI', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const client = createSystemOne({ model: 'mock' });
    server = createSystemOneHttpServer({ client });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves compressed Workbench HTML at GET / with ETag caching', async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const etag = res.headers.get('etag');
    expect(etag).toBeTruthy();
    const html = await res.text();
    expect(html).toContain('SystemOne Workbench');

    const cached = await fetch(`${baseUrl}/`, { headers: { 'If-None-Match': etag! } });
    expect(cached.status).toBe(304);
  });

  it('serves /health and /v1/models with ILMU, Antigravity, and Kiro presets', async () => {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.presets).toContain('ilmu-glm-flash');
    expect(health.presets).toContain('ilmu-mini');
    expect(health.presets).toContain('agy-hydrogen');
    expect(health.presets).toContain('kiro-haiku');

    const models = await fetch(`${baseUrl}/v1/models`).then((r) => r.json());
    expect(models.object).toBe('list');
    expect(models.data.length).toBeGreaterThanOrEqual(10);
  });

  it('handles Snap decisions and Sift extractions on POST /v1/systemone, /v1/snap, and /v1/sift', async () => {
    const snapRes = await fetch(`${baseUrl}/v1/snap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        state: 'Urgent outage on checkout payment system',
        questions: {
          team: {
            type: 'choice',
            criteria: {
              billing: 'payment checkout invoice',
              hr: 'hiring onboarding payroll',
            },
          },
        },
      }),
    });
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as { answers: { team: { choice: string } } };
    expect(snapJson.answers.team.choice).toBe('billing');

    const siftRes = await fetch(`${baseUrl}/v1/sift`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        state: 'Invoice issued 2026-09-02 for $250.00.',
        fields: {
          issued: { type: 'date' },
          total: { type: 'number', decimals: 2 },
        },
      }),
    });
    expect(siftRes.status).toBe(200);
    const siftJson = (await siftRes.json()) as {
      answers: { issued: { value: string }; total: { value: number } };
    };
    expect(siftJson.answers.issued.value).toBe('2026-09-02');
    expect(siftJson.answers.total.value).toBe(250);
  });

  it('returns 400 validation errors for malformed payloads', async () => {
    const res = await fetch(`${baseUrl}/v1/systemone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'hello' }),
    });
    expect(res.status).toBe(400);
  });
});
