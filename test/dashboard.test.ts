import { describe, it, expect, beforeEach } from 'vitest';
import { FakeKV, FakeRateLimiter, testEnv, type TestEnv } from './helpers';
import { handleDashboardRequest } from '../src/dashboard';
import { setupAdmin, createSession, sessionCookie } from '../src/auth';

const PASSWORD = 'correct horse battery';

async function authedCookie(kv: FakeKV): Promise<string> {
  await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
  const token = await createSession(kv as unknown as KVNamespace);
  return sessionCookie(token).split(';')[0];
}

function req(path: string, opts: RequestInit = {}): Request {
  return new Request(`https://worker.test${path}`, opts);
}

describe('Dashboard HTTP (setup / login / keys API)', () => {
  let kv: FakeKV;
  let env: TestEnv;

  beforeEach(() => {
    kv = new FakeKV();
    env = testEnv(kv);
  });

  it('GET /dashboard before setup shows the first-run password form', async () => {
    const res = await handleDashboardRequest(req('/dashboard'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Set admin password');
    expect(html).toContain('<form');
    expect(html).toContain('name="password"');
  });

  it('POST /api/setup rejects short passwords and accepts a good one', async () => {
    const short = await handleDashboardRequest(
      req('/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'short', confirm: 'short' }) }),
      env,
    );
    expect(short.status).toBe(400);
    const ok = await handleDashboardRequest(
      req('/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD, confirm: PASSWORD }) }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Set-Cookie')).toContain('fc_session=');
  });

  it('GET /dashboard after setup without a session shows the login form', async () => {
    await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
    const res = await handleDashboardRequest(req('/dashboard'), env);
    const html = await res.text();
    expect(html).toContain('Log in');
    expect(html).toContain('name="password"');
  });

  it('POST /api/login rejects a wrong password and accepts the right one', async () => {
    await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
    const bad = await handleDashboardRequest(
      req('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'nope-nope-nope' }) }),
      env,
    );
    expect(bad.status).toBe(401);
    const good = await handleDashboardRequest(
      req('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) }),
      env,
    );
    expect(good.status).toBe(200);
    expect(good.headers.get('Set-Cookie')).toContain('fc_session=');
  });

  it('keys API requires auth', async () => {
    await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
    for (const path of ['/api/keys', '/api/mcp-token']) {
      const res = await handleDashboardRequest(req(path), env);
      expect(res.status).toBe(401);
    }
    const add = await handleDashboardRequest(
      req('/api/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'fc-x' }) }),
      env,
    );
    expect(add.status).toBe(401);
  });

  it('authed: add a key, list shows the FULL value; add is append-only', async () => {
    const cookie = await authedCookie(kv);
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const add1 = await handleDashboardRequest(req('/api/keys', { method: 'POST', headers, body: JSON.stringify({ value: 'fc-first-key-value' }) }), env);
    expect(add1.status).toBe(201);
    const add2 = await handleDashboardRequest(req('/api/keys', { method: 'POST', headers, body: JSON.stringify({ value: 'fc-second-key-value' }) }), env);
    expect(add2.status).toBe(201);
    const list = await handleDashboardRequest(req('/api/keys', { headers: { Cookie: cookie } }), env);
    const keys = (await list.json()) as Array<{ value: string; enabled: boolean }>;
    expect(keys.map((k) => k.value)).toEqual(['fc-first-key-value', 'fc-second-key-value']);
    expect(keys.every((k) => k.enabled)).toBe(true);
  });

  it('authed: disable/enable and remove a single key', async () => {
    const cookie = await authedCookie(kv);
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const added = (await (
      await handleDashboardRequest(req('/api/keys', { method: 'POST', headers, body: JSON.stringify({ value: 'fc-to-toggle' }) }), env)
    ).json()) as { id: string };
    const disabled = await handleDashboardRequest(
      req(`/api/keys/${added.id}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) }),
      env,
    );
    expect(disabled.status).toBe(200);
    expect(((await disabled.json()) as { enabled: boolean }).enabled).toBe(false);
    const removed = await handleDashboardRequest(req(`/api/keys/${added.id}`, { method: 'DELETE', headers }), env);
    expect(removed.status).toBe(200);
    const list = (await (await handleDashboardRequest(req('/api/keys', { headers: { Cookie: cookie } }), env)).json()) as unknown[];
    expect(list).toHaveLength(0);
  });

  it('authed: MCP token is readable and rotatable', async () => {
    const cookie = await authedCookie(kv);
    const headers = { Cookie: cookie };
    const first = (await (await handleDashboardRequest(req('/api/mcp-token', { headers }), env)).json()) as { token: string };
    expect(first.token).toMatch(/^mcp_/);
    const rotated = (await (
      await handleDashboardRequest(req('/api/mcp-token/rotate', { method: 'POST', headers }), env)
    ).json()) as { token: string };
    expect(rotated.token).not.toBe(first.token);
  });

  it('dashboard HTML (authed) contains the key-management UI markers', async () => {
    const cookie = await authedCookie(kv);
    const res = await handleDashboardRequest(req('/dashboard', { headers: { Cookie: cookie } }), env);
    const html = await res.text();
    expect(html).toContain('Add key');
    expect(html).toContain('MCP token');
    expect(html).toContain('Copy');
    expect(html).toContain('role="status"');
  });

  it('unknown API paths: 401 without auth, 404 with auth', async () => {
    const noAuth = await handleDashboardRequest(req('/api/nope'), env);
    expect(noAuth.status).toBe(401);
    const cookie = await authedCookie(kv);
    const authed = await handleDashboardRequest(req('/api/nope', { headers: { Cookie: cookie } }), env);
    expect(authed.status).toBe(404);
  });

  it('POST /api/login is rate limited per client IP: 429 + Retry-After once the allowance is used up', async () => {
    await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
    const limiter = new FakeRateLimiter(2);
    const limitedEnv = testEnv(kv, limiter);
    const attempt = (password: string) =>
      handleDashboardRequest(
        req('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
          body: JSON.stringify({ password }),
        }),
        limitedEnv,
      );
    expect((await attempt('nope-nope-nope')).status).toBe(401);
    expect((await attempt('nope-nope-nope')).status).toBe(401);
    // Even the correct password is refused once limited — the check runs
    // before password verification, so guessing cannot continue.
    const blocked = await attempt(PASSWORD);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('60');
    expect(((await blocked.json()) as { error: string }).error).toContain('Too many login attempts');
    expect(blocked.headers.get('Set-Cookie')).toBeNull();
    expect(limiter.keys).toEqual([
      'firecrawl-mcp:login:203.0.113.7',
      'firecrawl-mcp:login:203.0.113.7',
      'firecrawl-mcp:login:203.0.113.7',
    ]);
  });

  it('POST /api/login without a client IP shares one fallback bucket; other IPs keep their own allowance', async () => {
    await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
    const limiter = new FakeRateLimiter(1);
    const limitedEnv = testEnv(kv, limiter);
    const attempt = (ip?: string) =>
      handleDashboardRequest(
        req('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(ip ? { 'cf-connecting-ip': ip } : {}) },
          body: JSON.stringify({ password: 'nope-nope-nope' }),
        }),
        limitedEnv,
      );
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
    expect((await attempt('198.51.100.9')).status).toBe(401);
    expect(limiter.keys).toEqual([
      'firecrawl-mcp:login:unknown',
      'firecrawl-mcp:login:unknown',
      'firecrawl-mcp:login:198.51.100.9',
    ]);
  });

  it('login page surfaces the server error (so a 429 is not shown as "Wrong password.")', async () => {
    await setupAdmin(kv as unknown as KVNamespace, PASSWORD);
    const res = await handleDashboardRequest(req('/dashboard'), env);
    const html = await res.text();
    expect(html).toContain('data.error');
  });
});
