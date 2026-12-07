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
};

/** Wrap a FakeKV as the Worker's Env (test-only cast). */
export function testEnv(kv: FakeKV): TestEnv {
  return { FIRECRAWL_KEYS_KV: kv as unknown as KVNamespace };
}
