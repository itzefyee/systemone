import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { ZodError } from 'zod';
import { createSystemOne, type SystemOneClient, type SystemOneClientConfig } from '../client.js';
import { MODEL_PRESETS, detectDefaultPreset } from '../presets.js';
import type { FieldSpec, SiftRequest, SnapRequest, StateInput } from '../types.js';
import type { ToolDescriptor } from '../core/workflows.js';
import { renderWorkbenchHtml } from './ui.js';

const MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface HttpServerOptions {
  client?: SystemOneClient;
  clientConfig?: SystemOneClientConfig;
  apiKey?: string;
  benchmarksPath?: string;
}

const FAVICON_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="none"><rect x="2" y="2" width="16" height="16" rx="4" fill="#0f5c5c"/><path d="M6 10.5L9 13.5L14.5 7" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  'utf8',
);

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const accept = String(req.headers['accept-encoding'] ?? '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...SECURITY_HEADERS,
  };

  if (raw.length > 512 && accept.includes('br')) {
    const compressed = brotliCompressSync(raw);
    headers['Content-Encoding'] = 'br';
    headers['Vary'] = 'Accept-Encoding';
    res.writeHead(status, headers);
    res.end(compressed);
    return;
  }
  if (raw.length > 512 && accept.includes('gzip')) {
    const compressed = gzipSync(raw);
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    res.writeHead(status, headers);
    res.end(compressed);
    return;
  }

  res.writeHead(status, headers);
  res.end(raw);
}

function buildWorkbenchBundle(defaultPreset: string): {
  html: Buffer;
  br: Buffer;
  gzip: Buffer;
  etag: string;
} {
  const html = Buffer.from(renderWorkbenchHtml(defaultPreset), 'utf8');
  return {
    html,
    br: brotliCompressSync(html),
    gzip: gzipSync(html),
    etag: `"${createHash('sha256').update(html).digest('hex').slice(0, 16)}"`,
  };
}

function sendWorkbench(
  req: IncomingMessage,
  res: ServerResponse,
  bundle: ReturnType<typeof buildWorkbenchBundle>,
): void {
  if (req.headers['if-none-match'] === bundle.etag) {
    res.writeHead(304, { ETag: bundle.etag, ...SECURITY_HEADERS });
    res.end();
    return;
  }

  const accept = String(req.headers['accept-encoding'] ?? '');
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=60, must-revalidate',
    ETag: bundle.etag,
    Vary: 'Accept-Encoding',
    ...SECURITY_HEADERS,
  };

  if (accept.includes('br')) {
    headers['Content-Encoding'] = 'br';
    res.writeHead(200, headers);
    res.end(bundle.br);
    return;
  }
  if (accept.includes('gzip')) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(bundle.gzip);
    return;
  }

  res.writeHead(200, headers);
  res.end(bundle.html);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Request body exceeds 16 MiB limit');
      (err as Error & { status?: number }).status = 413;
      throw err;
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('Request body must be a JSON object');
      (err as Error & { status?: number }).status = 400;
      throw err;
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    if ((e as { status?: number }).status) throw e;
    const err = new Error('Invalid JSON request body');
    (err as Error & { status?: number }).status = 400;
    throw err;
  }
}

/**
 * Drop-in HTTP server + interactive SystemOne Workbench UI:
 * - GET  /                      (Workbench UI with Brotli/Gzip + ETag)
 * - POST /v1/systemone          (Unified Snap/Sift dispatcher)
 * - POST /v1/snap               (Snap decisions)
 * - POST /v1/sift               (Sift extraction / compute / estimate / forecast)
 * - POST /v1/prune-tools | /v1/shrink
 * - GET  /v1/models | /v1/benchmarks | /health
 */
export function createSystemOneHttpServer(options: HttpServerOptions = {}): Server {
  const client = options.client ?? createSystemOne(options.clientConfig);
  const benchPath = options.benchmarksPath ?? join(process.cwd(), 'benchmarks-live.json');
  const defaultPreset =
    typeof options.clientConfig?.model === 'string'
      ? options.clientConfig.model
      : detectDefaultPreset();
  const workbenchBundle = buildWorkbenchBundle(defaultPreset);

  return createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/') {
        sendWorkbench(req, res, workbenchBundle);
        return;
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'public, max-age=86400, immutable',
          ...SECURITY_HEADERS,
        });
        res.end(FAVICON_SVG);
        return;
      }

      if (options.apiKey && pathname !== '/health') {
        const auth = req.headers.authorization ?? '';
        if (auth !== `Bearer ${options.apiKey}`) {
          sendJson(req, res, 401, { error: { message: 'Unauthorized', type: 'auth_error' } });
          return;
        }
      }

      if (method === 'GET' && pathname === '/health') {
        sendJson(req, res, 200, {
          ok: true,
          default_preset: detectDefaultPreset(),
          presets: Object.keys(MODEL_PRESETS),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/models') {
        sendJson(req, res, 200, {
          object: 'list',
          data: Object.values(MODEL_PRESETS).map((p) => ({
            id: p.id,
            object: 'model',
            tier: p.tier,
            description: p.description,
            backend_model: p.config().model,
            kind: p.config().kind,
          })),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/benchmarks') {
        if (existsSync(benchPath)) {
          const parsed = JSON.parse(readFileSync(benchPath, 'utf8'));
          sendJson(req, res, 200, parsed);
          return;
        }
        sendJson(req, res, 200, { timestamp: null, results: [] });
        return;
      }

      if (method === 'POST' && pathname === '/v1/systemone') {
        const body = await readJsonBody(req);
        if ('questions' in body) {
          const result = await client.snap(body as unknown as SnapRequest);
          sendJson(req, res, 200, result);
          return;
        }
        if ('fields' in body) {
          const result = await client.sift(body as unknown as SiftRequest);
          sendJson(req, res, 200, result);
          return;
        }
        sendJson(req, res, 400, {
          error: {
            message: 'Request must include either `questions` (Snap) or `fields` (Sift).',
            type: 'invalid_request_error',
          },
        });
        return;
      }

      if (method === 'POST' && (pathname === '/v1/snap' || pathname === '/v1/systemone/decide')) {
        const body = await readJsonBody(req);
        const result = await client.snap(body as unknown as SnapRequest);
        sendJson(req, res, 200, result);
        return;
      }

      if (method === 'POST' && (pathname === '/v1/sift' || pathname === '/v1/systemone/extract')) {
        const body = await readJsonBody(req);
        const result = await client.sift(body as unknown as SiftRequest);
        sendJson(req, res, 200, result);
        return;
      }

      if (
        method === 'POST' &&
        (pathname === '/v1/prune-tools' || pathname === '/v1/systemone/prune-tools')
      ) {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.tools) || body.state === undefined) {
          sendJson(req, res, 400, {
            error: {
              message: 'Request requires `state` and `tools` array.',
              type: 'invalid_request_error',
            },
          });
          return;
        }
        const result = await client.pruneTools({
          state: body.state as StateInput,
          tools: body.tools as ToolDescriptor[],
          topK: typeof body.topK === 'number' ? body.topK : undefined,
          minProbability: typeof body.minProbability === 'number' ? body.minProbability : undefined,
          alwaysInclude: Array.isArray(body.alwaysInclude)
            ? (body.alwaysInclude as string[])
            : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (method === 'POST' && (pathname === '/v1/shrink' || pathname === '/v1/systemone/shrink')) {
        const body = await readJsonBody(req);
        if (!body.fields || body.state === undefined) {
          sendJson(req, res, 400, {
            error: {
              message: 'Request requires `state` and `fields` map.',
              type: 'invalid_request_error',
            },
          });
          return;
        }
        const result = await client.shrinkContext({
          state: body.state as StateInput,
          fields: body.fields as Record<string, FieldSpec>,
          reference_date: typeof body.reference_date === 'string' ? body.reference_date : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          parallel_fields:
            typeof body.parallel_fields === 'boolean' ? body.parallel_fields : undefined,
        });
        sendJson(req, res, 200, result);
        return;
      }

      sendJson(req, res, 404, {
        error: { message: `Route not found: ${method} ${pathname}`, type: 'not_found' },
      });
    } catch (err) {
      if (err instanceof ZodError) {
        sendJson(req, res, 400, {
          error: {
            message: 'Request validation failed',
            type: 'validation_error',
            issues: err.issues,
          },
        });
        return;
      }
      const status = (err as { status?: number }).status ?? 500;
      const message = err instanceof Error ? err.message : 'Internal server error';
      sendJson(req, res, status, {
        error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' },
      });
    }
  });
}
