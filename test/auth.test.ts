import { describe, it, expect, beforeEach } from 'vitest';
import { FakeKV } from './helpers';
import {
  isSetup,
  setupAdmin,
  verifyAdmin,
  createSession,
  verifySession,
  deleteSession,
  getMcpToken,
  verifyMcpToken,
  rotateMcpToken,
} from '../src/auth';

describe('Auth (password hash + sessions + MCP token, all in KV)', () => {
  let kv: FakeKV;

  beforeEach(() => {
    kv = new FakeKV();
  });

  const asKV = () => kv as unknown as KVNamespace;

  it('starts unconfigured: no admin, no MCP token', async () => {
    expect(await isSetup(asKV())).toBe(false);
    expect(await getMcpToken(asKV())).toBeNull();
    expect(await verifyAdmin(asKV(), 'anything')).toBe(false);
  });

  it('setup stores a hash, never the plaintext password', async () => {
    const { mcpToken } = await setupAdmin(asKV(), 'correct horse battery');
    expect(await isSetup(asKV())).toBe(true);
    const raw = (await kv.get('admin', 'text')) as string;
    expect(raw).not.toContain('correct horse battery');
    const parsed = JSON.parse(raw) as { salt: string; hash: string };
    expect(parsed.salt).toBeTruthy();
    expect(parsed.hash).toBeTruthy();
    expect(mcpToken).toBeTruthy();
    expect(await getMcpToken(asKV())).toBe(mcpToken);
  });

  it('setup rejects short passwords and refuses a second setup', async () => {
    await expect(setupAdmin(asKV(), 'short')).rejects.toThrow(/at least 8/i);
    await setupAdmin(asKV(), 'long enough password');
    await expect(setupAdmin(asKV(), 'another long password')).rejects.toThrow(/already/i);
  });

  it('verify accepts the right password and rejects wrong ones', async () => {
    await setupAdmin(asKV(), 'correct horse battery');
    expect(await verifyAdmin(asKV(), 'correct horse battery')).toBe(true);
    expect(await verifyAdmin(asKV(), 'wrong password')).toBe(false);
    expect(await verifyAdmin(asKV(), 'Correct Horse Battery')).toBe(false);
  });

  it('sessions: create, verify, delete', async () => {
    const token = await createSession(asKV());
    expect(await verifySession(asKV(), token)).toBe(true);
    expect(await verifySession(asKV(), 'bogus-token')).toBe(false);
    await deleteSession(asKV(), token);
    expect(await verifySession(asKV(), token)).toBe(false);
  });

  it('expired sessions do not verify', async () => {
    await kv.put(
      'sessions:old-token',
      JSON.stringify({ createdAt: Date.now() - 40 * 86400_000, expiresAt: Date.now() - 10 * 86400_000 }),
    );
    expect(await verifySession(asKV(), 'old-token')).toBe(false);
  });

  it('MCP token: verify and rotate', async () => {
    const { mcpToken } = await setupAdmin(asKV(), 'correct horse battery');
    expect(await verifyMcpToken(asKV(), mcpToken)).toBe(true);
    expect(await verifyMcpToken(asKV(), 'nope')).toBe(false);
    const rotated = await rotateMcpToken(asKV());
    expect(rotated).not.toBe(mcpToken);
    expect(await verifyMcpToken(asKV(), rotated)).toBe(true);
    expect(await verifyMcpToken(asKV(), mcpToken)).toBe(false);
  });
});
