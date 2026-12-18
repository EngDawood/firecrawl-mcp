import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { FirecrawlClient, FirecrawlError } from './firecrawl';
import { KeyStore } from './keyStore';
import type { Env } from './types';

const BODY_LIMIT = 32 * 1024;
const TOKEN = /^[a-f0-9]{64}$/;
const scrapeBody = z.object({
  url: z.string().url().max(8192),
  formats: z.array(z.enum(['markdown', 'rawHtml', 'html'])).min(1).max(3).default(['markdown']),
  waitFor: z.number().int().min(0).max(10_000).optional(),
}).strict();

function json(body: unknown, status: number, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function fail(status: number, error: string, headers?: Record<string, string>): Response {
  return json({ success: false, error }, status, headers);
}

/** Both inputs have the same fixed byte length before the constant-time comparison. */
function authorized(request: Request, configured: string): boolean {
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get('Authorization') ?? '');
  if (!match) return false;
  const encode = new TextEncoder();
  return timingSafeEqual(encode.encode(match[1]), encode.encode(configured));
}

async function readJson(request: Request): Promise<unknown> {
  if (!request.body) throw new SyntaxError();
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      size += value.byteLength;
      if (size > BODY_LIMIT) throw new RangeError();
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function handleRestScrape(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail(405, 'Use POST.', { Allow: 'POST' });
  const token = env.SCRAPE_SERVICE_TOKEN;
  const hosts = (env.SCRAPE_ALLOWED_HOSTS ?? '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  if (!token || !TOKEN.test(token) || !hosts.length) return fail(503, 'Scrape is not configured.');
  if (!authorized(request, token)) return fail(401, 'Bearer authentication required.', { 'WWW-Authenticate': 'Bearer' });
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return fail(415, 'Content-Type must be application/json.');
  }

  let input: unknown;
  try {
    input = await readJson(request);
  } catch (error) {
    return error instanceof RangeError ? fail(413, 'Request body is too large.') : fail(400, 'Invalid JSON body.');
  }
  const parsed = scrapeBody.safeParse(input);
  if (!parsed.success) return fail(400, 'Expected url, supported formats and optional waitFor (0–10000 ms).');
  const target = new URL(parsed.data.url);
  if (target.protocol !== 'https:' || target.username || target.password || target.port || !hosts.includes(target.hostname)) {
    return fail(403, 'Scrape target is not allowed.');
  }

  const deadline = AbortSignal.timeout(50_000);
  const signal = AbortSignal.any([request.signal, deadline]);
  try {
    const upstream = await new FirecrawlClient(new KeyStore(env.FIRECRAWL_KEYS_KV)).call({
      method: 'POST', path: '/scrape', body: { ...parsed.data, url: target.href },
      scrapePolicy: { signal },
    }) as { success?: unknown; data?: Record<string, unknown> } | null;
    if (upstream?.success !== true || !upstream.data || typeof upstream.data !== 'object' || Array.isArray(upstream.data)) {
      return fail(502, 'Firecrawl did not return scrape data.');
    }
    const data: Record<string, string> = {};
    for (const key of ['markdown', 'rawHtml', 'html']) {
      if (typeof upstream.data[key] === 'string') data[key] = upstream.data[key];
    }
    return json({ success: true, data }, 200);
  } catch (error) {
    if (signal.aborted) return fail(504, 'Scrape timed out.');
    if (error instanceof FirecrawlError) {
      if (error.status === 402) return fail(402, 'Firecrawl quota exhausted.');
      if (error.status === 429) return fail(429, 'Firecrawl rate limited the scrape.');
      if (error.status === 408 || error.status === 504) return fail(504, 'Scrape timed out.');
      if (error.status === 400 || error.status === 422) return fail(422, 'Firecrawl rejected the scrape request.');
      if (error.status === 401 || error.status === 403) return fail(502, 'Firecrawl denied the scrape request.');
    }
    return fail(502, 'Firecrawl scrape unavailable.');
  }
}
