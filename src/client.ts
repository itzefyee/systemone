import type {
  ProviderConfig,
  SiftRequest,
  SiftResponse,
  SnapRequest,
  SnapResponse,
} from './types.js';
import { LRUCache } from './core/cache.js';
import { runSiftExtract } from './core/sift.js';
import { runSnapDecision } from './core/snap.js';
import {
  pruneTools,
  routeWithEscalation,
  shrinkContext,
  type PruneToolsRequest,
  type PruneToolsResult,
  type RouteWithEscalationRequest,
  type RouteWithEscalationResult,
  type ShrinkContextRequest,
  type ShrinkContextResult,
  type ToolDescriptor,
} from './core/workflows.js';
import { createProvider, type LLMProvider, type MockHandler } from './providers/index.js';

export interface SystemOneClientConfig {
  /** Default model preset ("ilmu-glm-flash" | "ilmu-mini" | "agy-hydrogen" | "kiro-haiku" | "luna" | "mock") or ProviderConfig */
  model?: string | ProviderConfig;
  /** Optional dedicated model for Snap decisions */
  snapModel?: string | ProviderConfig;
  /** Optional dedicated model for Sift extractions */
  siftModel?: string | ProviderConfig;
  /** Pre-instantiated custom provider instances keyed by model alias */
  providers?: Record<string, LLMProvider>;
  /** Optional custom fetch implementation (useful for proxies or testing) */
  fetchImpl?: typeof fetch;
  /** Optional mock handlers when using the "mock" preset */
  mockHandlers?: MockHandler;
  /** In-memory LRU response cache configuration (set maxEntries: 0 to disable) */
  cache?: {
    maxEntries?: number;
    ttlMs?: number;
  };
}

export class SystemOneClient {
  private readonly config: SystemOneClientConfig;
  private readonly providerCache = new Map<string, LLMProvider>();
  private readonly snapCache: LRUCache<SnapResponse>;
  private readonly siftCache: LRUCache<SiftResponse>;

  constructor(config: SystemOneClientConfig = {}) {
    this.config = config;
    if (config.providers) {
      for (const [k, p] of Object.entries(config.providers)) {
        this.providerCache.set(k, p);
      }
    }
    this.snapCache = new LRUCache<SnapResponse>(config.cache);
    this.siftCache = new LRUCache<SiftResponse>(config.cache);
  }

  private getProvider(
    requestedModel: string | undefined,
    fallback: string | ProviderConfig | undefined,
  ): LLMProvider {
    if (requestedModel && this.providerCache.has(requestedModel)) {
      return this.providerCache.get(requestedModel)!;
    }

    const target = requestedModel ?? fallback ?? this.config.model;
    const key = typeof target === 'string' ? target : JSON.stringify(target ?? 'default');
    const existing = this.providerCache.get(key);
    if (existing) return existing;

    const created = createProvider(target, {
      fetchImpl: this.config.fetchImpl,
      mockHandlers: this.config.mockHandlers,
    });
    this.providerCache.set(key, created);
    return created;
  }

  /**
   * Snap Decision Engine (noul, choice, score with calibrated probabilities).
   */
  async snap(request: SnapRequest): Promise<SnapResponse> {
    const provider = this.getProvider(request.model, this.config.snapModel);
    return runSnapDecision(provider, request, this.snapCache);
  }

  /** Alias for `snap()` */
  async decide(request: SnapRequest): Promise<SnapResponse> {
    return this.snap(request);
  }

  /**
   * Sift Extraction, Computation, Estimation & Forecasting Engine.
   */
  async sift(request: SiftRequest): Promise<SiftResponse> {
    const provider = this.getProvider(request.model, this.config.siftModel);
    return runSiftExtract(provider, request, this.siftCache);
  }

  /** Alias for `sift()` */
  async extract(request: SiftRequest): Promise<SiftResponse> {
    return this.sift(request);
  }

  /**
   * Unified SystemOne dispatcher:
   * - Requests with `questions` route to Snap
   * - Requests with `fields` route to Sift
   */
  async systemone(request: SnapRequest): Promise<SnapResponse>;
  async systemone(request: SiftRequest): Promise<SiftResponse>;
  async systemone(request: SnapRequest | SiftRequest): Promise<SnapResponse | SiftResponse> {
    if ('questions' in request) {
      return this.snap(request);
    }
    return this.sift(request);
  }

  /**
   * Snap-powered tool pruning (e.g. 40 tools -> top 10 relevant tools).
   */
  async pruneTools<T extends ToolDescriptor>(
    request: PruneToolsRequest<T>,
  ): Promise<PruneToolsResult<T>> {
    return pruneTools(this, request);
  }

  /**
   * Sift-powered context shrinking (distill raw logs/docs into compact typed JSON).
   */
  async shrinkContext(request: ShrinkContextRequest): Promise<ShrinkContextResult> {
    return shrinkContext(this, request);
  }

  /**
   * System 1 -> System 2 confidence-gated router.
   */
  async routeWithEscalation<TEscalation = unknown>(
    request: RouteWithEscalationRequest<TEscalation>,
  ): Promise<RouteWithEscalationResult<TEscalation>> {
    return routeWithEscalation(this, request);
  }

  clearCache(): void {
    this.snapCache.clear();
    this.siftCache.clear();
  }

  /** Pre-warm configured persistent CLI workers (e.g. Kiro ACP / Antigravity stream-json) at server startup. */
  async prewarm(): Promise<void> {
    const targets = new Set<string | ProviderConfig | undefined>([
      this.config.snapModel ?? this.config.model,
      this.config.siftModel ?? this.config.model,
    ]);
    await Promise.all(
      Array.from(targets).map(async (target) => {
        const provider = this.getProvider(undefined, target);
        await provider.prewarm?.();
      }),
    );
  }

  /** Gracefully terminate any persistent warm CLI worker processes. */
  dispose(): void {
    for (const provider of this.providerCache.values()) {
      provider.dispose?.();
    }
  }
}

export function createSystemOne(config: SystemOneClientConfig = {}): SystemOneClient {
  return new SystemOneClient(config);
}
