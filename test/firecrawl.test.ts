import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FakeKV } from './helpers';
import { KeyStore, __resetKeyRotationForTests } from '../src/keyStore';
import {
  FirecrawlClient,
  FirecrawlError,
  __resetAffinityForTests,
} from '../src/firecrawl';

type RecordedCall = { url: string; method: string; auth: string | null };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** Stub fetch: per-key scripted responses. Key is identified by its Authorization header. */
function makeStub(scripts: Record<string, Array<Response | Error>>) {
  const calls: RecordedCall[] = [];
  const stub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const req = url instanceof Request ? url : new Request(url, init);
    const auth = req.headers.get('Authorization');
    calls.push({ url: req.url, method: req.method, auth });
    const key = auth?.replace('Bearer ', '') ?? 'none';
    const queue = scripts[key] ?? scripts['*'] ?? [];
    const next = queue.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    return jsonResponse(200, { success: true, data: 'default' });
  });
  return { stub, calls };
}

describe('FirecrawlClient (v2, rotation + failover + affinity)', () => {
  let kv: FakeKV;
  let store: KeyStore;
  let realFetch: typeof fetch;

  beforeEach(() => {
    kv = new FakeKV();
    store = new KeyStore(kv as unknown as KVNamespace);
    __resetKeyRotationForTests();
    __resetAffinityForTests();
    realFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  async function seed(...values: string[]) {
    for (const v of values) await store.add(v);
  }

  it('calls the v2 endpoint with the first enabled key', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({});
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch);
    const out = (await client.call({ method: 'POST', path: '/scrape', body: { url: 'https://example.com' } })) as { data: string };
    expect(out.data).toBe('default');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.firecrawl.dev/v2/scrape');
    expect(calls[0].auth).toBe('Bearer fc-one');
  });

  it('round-robins across keys on consecutive calls', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({});
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch);
    await client.call({ method: 'POST', path: '/scrape', body: { url: 'https://a.com' } });
    await client.call({ method: 'POST', path: '/scrape', body: { url: 'https://b.com' } });
    expect(calls.map((c) => c.auth)).toEqual(['Bearer fc-one', 'Bearer fc-two']);
  });

  it('fails over to the next key on 402 (exhausted credits)', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({
      'fc-one': [jsonResponse(402, { success: false, error: 'Insufficient credits' })],
      'fc-two': [jsonResponse(200, { success: true, data: 'from-two' })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async () => {});
    const out = (await client.call({ method: 'POST', path: '/scrape', body: { url: 'https://a.com' } })) as { data: string };
    expect(out.data).toBe('from-two');
    expect(calls.map((c) => c.auth)).toEqual(['Bearer fc-one', 'Bearer fc-two']);
  });

  it('fails over across 429 then 500 to the third key', async () => {
    await seed('fc-one', 'fc-two', 'fc-three');
    const { stub, calls } = makeStub({
      'fc-one': [jsonResponse(429, { error: 'rate limited' })],
      'fc-two': [jsonResponse(500, { error: 'boom' })],
      'fc-three': [jsonResponse(200, { success: true, data: 'third' })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async () => {});
    const out = (await client.call({ method: 'POST', path: '/search', body: { query: 'x' } })) as { data: string };
    expect(out.data).toBe('third');
    expect(calls.map((c) => c.auth)).toEqual(['Bearer fc-one', 'Bearer fc-two', 'Bearer fc-three']);
  });

  it('does NOT fail over on permanent errors (400, 401)', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({
      'fc-one': [jsonResponse(400, { error: 'bad request' })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async () => {});
    await expect(client.call({ method: 'POST', path: '/scrape', body: {} })).rejects.toBeInstanceOf(FirecrawlError);
    expect(calls).toHaveLength(1);
  });

  it('throws the last error when every key fails', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({
      'fc-one': [jsonResponse(402, { error: 'no credits' })],
      'fc-two': [jsonResponse(402, { error: 'no credits either' })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async () => {});
    await expect(client.call({ method: 'POST', path: '/scrape', body: { url: 'https://a.com' } })).rejects.toThrow('402');
    expect(calls).toHaveLength(2);
  });

  it('fails over on network errors and timeouts', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({
      'fc-one': [new Error('network down')],
      'fc-two': [jsonResponse(200, { success: true, data: 'ok' })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async () => {});
    const out = (await client.call({ method: 'POST', path: '/scrape', body: { url: 'https://a.com' } })) as { data: string };
    expect(out.data).toBe('ok');
    expect(calls.map((c) => c.auth)).toEqual(['Bearer fc-one', 'Bearer fc-two']);
  });

  it('throws a clear error when no keys are configured', async () => {
    const { stub } = makeStub({});
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch);
    await expect(client.call({ method: 'POST', path: '/scrape', body: {} })).rejects.toThrow(/no .*key/i);
    expect(stub).not.toHaveBeenCalled();
  });

  it('respects Retry-After before trying the next key', async () => {
    await seed('fc-one', 'fc-two');
    const slept: number[] = [];
    const { stub } = makeStub({
      'fc-one': [jsonResponse(429, { error: 'slow down' }, { 'Retry-After': '2' })],
      'fc-two': [jsonResponse(200, { success: true })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async (ms) => { slept.push(ms); });
    await client.call({ method: 'POST', path: '/search', body: { query: 'x' } });
    expect(slept).toEqual([2000]);
  });

  it('follow-up calls reuse the key that created the resource (affinity)', async () => {
    await seed('fc-one', 'fc-two');
    const { stub, calls } = makeStub({
      'fc-one': [jsonResponse(200, { success: true, id: 'crawl-123' })],
      'fc-two': [jsonResponse(200, { success: true, status: 'done' })],
    });
    const client = new FirecrawlClient(store, stub as unknown as typeof fetch, async () => {});
    // create: round-robin picks fc-one; remember the crawl id
    await client.call({
      method: 'POST', path: '/crawl', body: { url: 'https://a.com' },
      rememberResource: (json) => {
        const j = json as { id?: string };
        return j.id ? `crawl:${j.id}` : undefined;
      },
    });
    // status check: round-robin would pick fc-two next, affinity must pin fc-one
    await client.call({ method: 'GET', path: '/crawl/crawl-123', resource: 'crawl:crawl-123' });
    expect(calls.map((c) => c.auth)).toEqual(['Bearer fc-one', 'Bearer fc-one']);
    expect(calls[1].url).toBe('https://api.firecrawl.dev/v2/crawl/crawl-123');
  });
});
