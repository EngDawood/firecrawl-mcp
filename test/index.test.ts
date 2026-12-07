import { describe, it, expect, beforeEach } from 'vitest';
import { FakeKV, testEnv, type TestEnv } from './helpers';
import worker from '../src/index';

describe('Worker entry routing', () => {
  let kv: FakeKV;
  let env: TestEnv;

  beforeEach(() => {
    kv = new FakeKV();
    env = testEnv(kv);
  });

  it('GET / redirects to /dashboard', async () => {
    const res = await worker.fetch(new Request('https://worker.test/'), env);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://worker.test/dashboard');
  });

  it('GET /dashboard serves the setup page when unconfigured', async () => {
    const res = await worker.fetch(new Request('https://worker.test/dashboard'), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Set admin password');
  });

  it('GET /mcp without a token is 401', async () => {
    const res = await worker.fetch(
      new Request('https://worker.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it('unknown paths 404', async () => {
    const res = await worker.fetch(new Request('https://worker.test/nope'), env);
    expect(res.status).toBe(404);
  });
});
