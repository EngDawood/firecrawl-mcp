/**
 * In-memory fake for the Cloudflare KVNamespace binding, for tests only.
 * Implements the subset of the KV API the Worker uses.
 */
export class FakeKV {
  private store = new Map<string, string>();

  async get(key: string, typeOrOptions?: 'text' | 'json' | { type?: 'text' | 'json' }): Promise<string | Record<string, unknown> | null> {
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    const type = typeof typeOrOptions === 'string' ? typeOrOptions : typeOrOptions?.type ?? 'text';
    if (type === 'json') return JSON.parse(raw) as Record<string, unknown>;
    return raw;
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options?: { prefix?: string }): Promise<{ keys: { name: string }[] }> {
    const names = [...this.store.keys()]
      .filter((k) => !options?.prefix || k.startsWith(options.prefix))
      .map((name) => ({ name }));
    return { keys: names };
  }
}

export type TestEnv = {
  FIRECRAWL_KEYS_KV: KVNamespace;
  LOGIN_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
};

/**
 * In-memory fake for the Cloudflare Rate Limiting binding, for tests only.
 * Allows `allow` calls per key, then denies; records every key it saw.
 */
export class FakeRateLimiter {
  readonly keys: string[] = [];
  private counts = new Map<string, number>();

  constructor(private readonly allow: number) {}

  async limit(options: { key: string }): Promise<{ success: boolean }> {
    this.keys.push(options.key);
    const count = (this.counts.get(options.key) ?? 0) + 1;
    this.counts.set(options.key, count);
    return { success: count <= this.allow };
  }
}

/** Wrap a FakeKV (and optional fake rate limiter) as the Worker's Env. */
export function testEnv(kv: FakeKV, limiter?: FakeRateLimiter): TestEnv {
  return {
    FIRECRAWL_KEYS_KV: kv as unknown as KVNamespace,
    ...(limiter ? { LOGIN_RATE_LIMITER: limiter } : {}),
  };
}
