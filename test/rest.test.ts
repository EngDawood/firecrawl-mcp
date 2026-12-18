import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupAdmin } from '../src/auth';
import worker from '../src/index';
import { KeyStore } from '../src/keyStore';
import type { Env } from '../src/types';
import { FakeKV, testEnv } from './helpers';

const serviceToken = 'a'.repeat(64);
const target = 'https://papers.test/search?q=reading';
let env: Env;
let sent: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

function post(body: unknown = { url: target }, token = serviceToken, path = '/v2/scrape') {
  return worker.fetch(new Request(`https://gateway.test${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
}

beforeEach(async () => {
  env = { ...testEnv(new FakeKV()), SCRAPE_SERVICE_TOKEN: serviceToken, SCRAPE_ALLOWED_HOSTS: ' papers.test, SECOND.test ' };
  const store = new KeyStore(env.FIRECRAWL_KEYS_KV);
  await store.add('fc-fixture-first');
  sent = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ success: true, data: { markdown: 'paper', internal: 'hidden' } }));
  vi.stubGlobal('fetch', sent);
});
afterEach(() => vi.unstubAllGlobals());

describe('protected REST scrape', () => {
  it('uses only the exact v2 scrape route', async () => {
    expect((await post({ url: target }, serviceToken, '/v2/crawl')).status).toBe(404);
    expect((await post({ url: target }, serviceToken, '/v1/scrape')).status).toBe(404);
    expect((await post({ url: target }, serviceToken, '/v2/scrape/interact')).status).toBe(404);
    const res = await worker.fetch(new Request('https://gateway.test/v2/scrape'), env);
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
    expect(sent).not.toHaveBeenCalled();
  });

  it('fails closed without a valid configured token and target list', async () => {
    delete env.SCRAPE_ALLOWED_HOSTS;
    expect((await post()).status).toBe(503);
    env.SCRAPE_ALLOWED_HOSTS = 'papers.test';
    env.SCRAPE_SERVICE_TOKEN = 'short';
    expect((await post()).status).toBe(503);
    expect(sent).not.toHaveBeenCalled();
  });

  it('keeps MCP, REST, and upstream bearer credentials separate', async () => {
    const { mcpToken } = await setupAdmin(env.FIRECRAWL_KEYS_KV, 'test-password');
    for (const invalid of [mcpToken, 'fc-fixture-first', 'b'.repeat(64), '']) {
      const res = await post({ url: target }, invalid);
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    }
    expect((await post({}, serviceToken, '/mcp')).status).toBe(401);
    expect(sent).not.toHaveBeenCalled();
  });

  it('checks JSON, payload size and supported fields before contacting upstream', async () => {
    const make = (body: string, contentType: string) => worker.fetch(new Request('https://gateway.test/v2/scrape', {
      method: 'POST', headers: { Authorization: `Bearer ${serviceToken}`, 'Content-Type': contentType }, body,
    }), env);
    expect((await make('not JSON', 'text/plain')).status).toBe(415);
    expect((await make('{', 'application/json')).status).toBe(400);
    expect((await make(' '.repeat(32769), 'application/json')).status).toBe(413);
    expect((await post({ url: target, headers: { Cookie: 'fixture' } })).status).toBe(400);
    expect((await post({ url: target, formats: ['screenshot'] })).status).toBe(400);
    expect((await post({ url: target, waitFor: 20_000 })).status).toBe(400);
    expect(sent).not.toHaveBeenCalled();
  });

  it('limits targets to configured exact HTTPS hostnames and default ports', async () => {
    for (const url of ['http://papers.test', 'https://papers.test.evil.test/', 'https://u:p@papers.test/', 'https://papers.test:8443/', 'https://127.0.0.1/', 'https://other.test']) {
      expect((await post({ url })).status).toBe(403);
    }
    expect(sent).not.toHaveBeenCalled();
  });

  it('returns the client response contract and sends only the KV credential upstream', async () => {
    const body = { url: target, formats: ['markdown', 'rawHtml'], waitFor: 6000 };
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ success: true, data: { markdown: 'paper' } });
    expect(sent).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledWith('https://api.firecrawl.dev/v2/scrape', expect.objectContaining({
      method: 'POST', redirect: 'error', body: JSON.stringify(body), headers: { Authorization: 'Bearer fc-fixture-first', 'Content-Type': 'application/json' },
    }));
  });

  it.each([402, 429])('tries another enabled key after quota rejection %s', async (status) => {
    await new KeyStore(env.FIRECRAWL_KEYS_KV).add('fc-fixture-second');
    sent.mockResolvedValueOnce(Response.json({ error: 'fixture' }, { status }));
    expect((await post()).status).toBe(200);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(new Headers(sent.mock.calls[0]?.[1]?.headers).get('Authorization')).not.toBe(new Headers(sent.mock.calls[1]?.[1]?.headers).get('Authorization'));
  });

  it.each([[401, 502], [403, 502], [500, 502], [504, 504]])('does not replay %s or expose the upstream body', async (upstream, status) => {
    await new KeyStore(env.FIRECRAWL_KEYS_KV).add('fc-fixture-second');
    sent.mockResolvedValueOnce(Response.json({ error: 'private upstream detail' }, { status: upstream }));
    const res = await post();
    expect(res.status).toBe(status);
    expect(await res.text()).not.toContain('private upstream detail');
    expect(sent).toHaveBeenCalledOnce();
  });

  it('rejects malformed upstream success responses', async () => {
    sent.mockResolvedValueOnce(Response.json({ success: true, data: [] }));
    expect((await post()).status).toBe(502);
  });
});
