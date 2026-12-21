/**
 * Dashboard + MCP authentication, all state in KV.
 *
 * - Admin password: first visit sets it; only a salted SHA-256 hash is stored.
 * - Sessions: random token in KV (30 days), carried in an HttpOnly cookie.
 * - MCP bearer token: generated at setup, stored in KV, shown in the
 *   dashboard for the MCP client config. REST has its own, separate secret.
 */

const ADMIN_KV_KEY = 'admin';
const MCP_TOKEN_KV_KEY = 'mcp_token';
const SESSION_PREFIX = 'sessions:';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MIN_PASSWORD_LENGTH = 8;

export const SESSION_COOKIE = 'fc_session';

type AdminRecord = { salt: string; hash: string };
type SessionRecord = { createdAt: number; expiresAt: number };

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return hex(digest);
}

function randomHex(bytes = 16): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return hex(arr.buffer as ArrayBuffer);
}

export async function isSetup(kv: KVNamespace): Promise<boolean> {
  return (await kv.get(ADMIN_KV_KEY, 'text')) !== null;
}

/** First-run setup: store the password hash and generate the MCP token. */
export async function setupAdmin(kv: KVNamespace, password: string): Promise<{ mcpToken: string }> {
  if (await isSetup(kv)) throw new Error('Admin password is already set.');
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const salt = randomHex(16);
  const hash = await sha256Hex(`${salt}:${password}`);
  await kv.put(ADMIN_KV_KEY, JSON.stringify({ salt, hash } satisfies AdminRecord));
  const mcpToken = `mcp_${randomHex(24)}`;
  await kv.put(MCP_TOKEN_KV_KEY, mcpToken);
  return { mcpToken };
}

export async function verifyAdmin(kv: KVNamespace, password: string): Promise<boolean> {
  const raw = await kv.get(ADMIN_KV_KEY, 'json');
  if (!raw || typeof raw !== 'object') return false;
  const { salt, hash } = raw as AdminRecord;
  if (!salt || !hash) return false;
  const candidate = await sha256Hex(`${salt}:${password}`);
  return candidate === hash;
}

export async function createSession(kv: KVNamespace): Promise<string> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const record: SessionRecord = { createdAt: now, expiresAt: now + SESSION_TTL_MS };
  await kv.put(`${SESSION_PREFIX}${token}`, JSON.stringify(record));
  return token;
}

export async function verifySession(kv: KVNamespace, token: string): Promise<boolean> {
  if (!token) return false;
  const raw = await kv.get(`${SESSION_PREFIX}${token}`, 'json');
  if (!raw || typeof raw !== 'object') return false;
  const { expiresAt } = raw as SessionRecord;
  if (typeof expiresAt !== 'number' || expiresAt <= Date.now()) {
    await kv.delete(`${SESSION_PREFIX}${token}`);
    return false;
  }
  return true;
}

export async function deleteSession(kv: KVNamespace, token: string): Promise<void> {
  await kv.delete(`${SESSION_PREFIX}${token}`);
}

export async function getMcpToken(kv: KVNamespace): Promise<string | null> {
  return kv.get(MCP_TOKEN_KV_KEY, 'text');
}

export async function verifyMcpToken(kv: KVNamespace, token: string): Promise<boolean> {
  if (!token) return false;
  const stored = await getMcpToken(kv);
  return stored !== null && stored === token;
}

/** Replace the MCP token (dashboard "Regenerate" button). Old token stops working. */
export async function rotateMcpToken(kv: KVNamespace): Promise<string> {
  const next = `mcp_${randomHex(24)}`;
  await kv.put(MCP_TOKEN_KV_KEY, next);
  return next;
}

export function sessionCookie(token: string): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export function readSessionCookie(request: Request): string | undefined {
  const header = request.headers.get('Cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) return rest.join('=').trim() || undefined;
  }
  return undefined;
}
