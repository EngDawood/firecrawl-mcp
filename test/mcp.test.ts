import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FakeKV, testEnv, type TestEnv } from './helpers';
import { KeyStore, __resetKeyRotationForTests } from '../src/keyStore';
import { __resetAffinityForTests } from '../src/firecrawl';
import { setupAdmin } from '../src/auth';
import { handleMcpRequest } from '../src/mcp';
import { FIRECRAWL_TOOLS } from '../src/tools';

const PROTOCOL = '2025-06-18';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function mcpRequest(body: unknown, token?: string): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request('https://worker.test/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
}

function rpc(id: number, method: string, params: unknown) {
  return { jsonrpc: '2.0', id, method, params };
}

async function rpcCall(env: TestEnv, token: string, id: number, method: string, params: unknown, fetchFn: typeof fetch) {
  const res = await handleMcpRequest(mcpRequest(rpc(id, method, params), token), env, fetchFn);
  expect(res.status).toBe(200);
  return (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } };
}

describe('MCP endpoint (Streamable HTTP, bearer-protected)', () => {
  let kv: FakeKV;
  let env: TestEnv;
  let token: string;

  beforeEach(async () => {
    kv = new FakeKV();
    env = testEnv(kv);
    __resetKeyRotationForTests();
    __resetAffinityForTests();
    ({ mcpToken: token } = await setupAdmin(kv as unknown as KVNamespace, 'correct horse battery'));
  });

  it('rejects /mcp without a token and with a wrong token', async () => {
    const noAuth = await handleMcpRequest(mcpRequest(rpc(1, 'initialize', {})), env);
    expect(noAuth.status).toBe(401);
    const wrong = await handleMcpRequest(mcpRequest(rpc(1, 'initialize', {}), 'mcp_wrong'), env);
    expect(wrong.status).toBe(401);
  });

  it('initialize + tools/list exposes all 26 tools', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { success: true })) as unknown as typeof fetch;
    const init = await rpcCall(env, token, 1, 'initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'test', version: '0.0.0' },
    }, fetchFn);
    expect((init.result as { serverInfo?: { name: string } }).serverInfo?.name).toBe('firecrawl-multi-key');
    const list = await rpcCall(env, token, 2, 'tools/list', {}, fetchFn);
    const tools = (list.result as { tools: Array<{ name: string }> }).tools;
    expect(tools).toHaveLength(26);
    expect(tools.map((t) => t.name).sort()).toEqual(FIRECRAWL_TOOLS.map((t) => t.name).sort());
  });

  it('tools/call scrape returns mocked Firecrawl data using the first key', async () => {
    const store = new KeyStore(kv as unknown as KVNamespace);
    await store.add('fc-one');
    await store.add('fc-two');
    const calls: Array<{ auth: string | null; url: string }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const req = url instanceof Request ? url : new Request(url, init);
      calls.push({ auth: req.headers.get('Authorization'), url: req.url });
      return jsonResponse(200, { success: true, data: { markdown: '# hello' } });
    }) as unknown as typeof fetch;

    const out = await rpcCall(env, token, 1, 'tools/call', {
      name: 'firecrawl_scrape',
      arguments: { url: 'https://example.com' },
    }, fetchFn);
    const content = (out.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toContain('# hello');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.firecrawl.dev/v2/scrape');
    expect(calls[0].auth).toBe('Bearer fc-one');
  });

  it('mocked end-to-end: consecutive scrapes rotate keys', async () => {
    const store = new KeyStore(kv as unknown as KVNamespace);
    await store.add('fc-one');
    await store.add('fc-two');
    const auths: Array<string | null> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const req = url instanceof Request ? url : new Request(url, init);
      auths.push(req.headers.get('Authorization'));
      return jsonResponse(200, { success: true, data: {} });
    }) as unknown as typeof fetch;

    await rpcCall(env, token, 1, 'tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://a.com' } }, fetchFn);
    await rpcCall(env, token, 2, 'tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://b.com' } }, fetchFn);
    expect(auths).toEqual(['Bearer fc-one', 'Bearer fc-two']);
  });

  it('mocked end-to-end: 402 on the first key fails over to the second', async () => {
    const store = new KeyStore(kv as unknown as KVNamespace);
    await store.add('fc-one');
    await store.add('fc-two');
    const auths: Array<string | null> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const req = url instanceof Request ? url : new Request(url, init);
      auths.push(req.headers.get('Authorization'));
      if (req.headers.get('Authorization') === 'Bearer fc-one') {
        return jsonResponse(402, { success: false, error: 'Insufficient credits' });
      }
      return jsonResponse(200, { success: true, data: { markdown: 'from two' } });
    }) as unknown as typeof fetch;

    const out = await rpcCall(env, token, 1, 'tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://a.com' } }, fetchFn);
    const content = (out.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toContain('from two');
    expect(auths).toEqual(['Bearer fc-one', 'Bearer fc-two']);
  });

  it('tools/call with no keys configured returns a clear MCP error', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { success: true })) as unknown as typeof fetch;
    const out = await rpcCall(env, token, 1, 'tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://a.com' } }, fetchFn);
    expect(out.error ?? out.result).toBeTruthy();
    const result = out.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
    expect(result?.isError).toBe(true);
    expect(result?.content?.[0]?.text).toMatch(/no .*key/i);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
