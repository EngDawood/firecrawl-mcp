/**
 * Firecrawl v2 API client with multi-key rotation, failover and affinity.
 *
 * Design borrowed (MIT) from lucian-voss/firecrawl-mcp-multiple-keys:
 * round-robin key selection, per-resource key affinity (a crawl/agent job
 * stays with the key that created it), and retry handling. One deliberate
 * difference: on a retryable failure this client FAILS OVER to the next key
 * (the original retried the same key), because a 402/429 usually means that
 * account's quota is spent — another account's key may still work.
 *
 * Firecrawl v2 only: https://api.firecrawl.dev/v2
 * (v1 shuts down 10 Dec 2026.)
 */

import { KeyStore, type StoredKey } from './keyStore';

export const FIRECRAWL_API_BASE = 'https://api.firecrawl.dev/v2';

/** Statuses worth trying the next key for. 402 = this account is out of credits. */
const RETRYABLE_STATUSES = new Set([402, 408, 429, 500, 502, 503, 504]);

const MAX_AFFINITIES = 4096;

/** Key affinity: resource id ("crawl:abc") -> key value. Bounded FIFO, process-local. */
const affinities = new Map<string, string>();

export function __resetAffinityForTests(): void {
  affinities.clear();
}

function rememberAffinity(resource: string, key: string): void {
  affinities.set(resource, key);
  if (affinities.size > MAX_AFFINITIES) {
    const oldest = affinities.keys().next().value;
    if (oldest) affinities.delete(oldest);
  }
}

function rememberAffinities(resources: string | string[] | undefined, key: string): void {
  if (!resources) return;
  for (const resource of Array.isArray(resources) ? resources : [resources]) {
    rememberAffinity(resource, key);
  }
}

export class FirecrawlError extends Error {
  headers?: Headers;
  constructor(
    public status: number,
    public body: string,
  ) {
    super(`Firecrawl API error ${status}: ${body.slice(0, 200)}`);
    this.name = 'FirecrawlError';
  }
}

export type FirecrawlRequest = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path under /v2, e.g. '/scrape'. */
  path: string;
  body?: unknown;
  /** REST only: a shared deadline and failover after explicit quota/rate-limit rejection only. */
  scrapePolicy?: { signal: AbortSignal };
  /** Affinity resource, e.g. 'crawl:abc123' — follow-ups reuse the creating key. */
  resource?: string;
  /** Extract affinity resource id(s) from a successful JSON response. */
  rememberResource?: (json: unknown) => string | string[] | undefined;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get('Retry-After');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return undefined;
}

export class FirecrawlClient {
  constructor(
    private store: KeyStore,
    private fetchFn: typeof fetch = fetch,
    private sleepFn: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  async call(req: FirecrawlRequest): Promise<unknown> {
    // Affinity: a follow-up for a known resource must use its creating key.
    if (req.resource) {
      const affinityKey = affinities.get(req.resource);
      if (affinityKey) {
        const keys = await this.store.list();
        const entry = keys.find((k) => k.value === affinityKey);
        if (!entry) {
          throw new Error(
            `Unknown resource for this key pool: ${req.resource} was created by a key that is no longer stored.`,
          );
        }
        if (!entry.enabled) {
          throw new Error(`Resource ${req.resource} was created by a disabled key. Re-enable that key first.`);
        }
        return this.attempt(req, entry);
      }
    }

    req.scrapePolicy?.signal.throwIfAborted();
    const rotation = await this.store.takeRotation();
    if (rotation.length === 0) {
      throw new Error('No Firecrawl API keys configured. Add one in the dashboard first.');
    }

    let lastError: unknown;
    for (const entry of rotation) {
      req.scrapePolicy?.signal.throwIfAborted();
      try {
        return await this.attempt(req, entry);
      } catch (error) {
        if (req.scrapePolicy) {
          if (!(error instanceof FirecrawlError) || (error.status !== 402 && error.status !== 429)) throw error;
          lastError = error;
          continue;
        }
        if (error instanceof FirecrawlError && !RETRYABLE_STATUSES.has(error.status)) throw error;
        lastError = error;
        // Retryable: wait out Retry-After (capped at 10s) then try the next key.
        if (error instanceof FirecrawlError) {
          const wait = parseRetryAfter(error.headers ?? new Headers());
          if (wait !== undefined) await this.sleepFn(Math.min(wait, 10_000));
        }
      }
    }
    throw lastError;
  }

  private async attempt(req: FirecrawlRequest, entry: StoredKey): Promise<unknown> {
    const url = `${FIRECRAWL_API_BASE}${req.path}`;
    const isForm = req.body instanceof FormData;
    const bodyInit: BodyInit | undefined =
      req.body === undefined ? undefined : isForm ? (req.body as FormData) : JSON.stringify(req.body);
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: req.method,
        headers: isForm
          ? { Authorization: `Bearer ${entry.value}` }
          : {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${entry.value}`,
            },
        body: bodyInit,
        signal: req.scrapePolicy?.signal ?? AbortSignal.timeout(60_000),
        ...(req.scrapePolicy ? { redirect: 'error' as const } : {}),
      });
    } catch (error) {
      // Network error / timeout: retryable, fail over to the next key.
      throw error;
    }

    const text = await response.text();
    if (!response.ok) {
      const error = new FirecrawlError(response.status, text || response.statusText);
      error.headers = response.headers;
      throw error;
    }

    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    if (req.rememberResource) {
      rememberAffinities(req.rememberResource(json), entry.value);
    }
    return json;
  }
}
