/**
 * Dashboard: setup / login / key management UI + JSON API.
 *
 * Design: plain HTML/CSS/JS served by the Worker (no framework, no CDN).
 * Applied from the jakubkrehel better-* skills:
 * - better-colors: semantic oklch tokens, one accent + status ramps, single
 *   switching mechanism (prefers-color-scheme), one filled primary per view.
 * - better-typography: system stack, 16px inputs (no iOS zoom), unitless
 *   line-heights, tabular-nums for counts, key values in mono with
 *   overflow-wrap so long keys never escape their row.
 * - better-layout: space groups (8px in, 16px+ between), logical properties,
 *   shared edges, max-width container, reflow at 320px.
 * - better-ui: borders for structure, hover only under (hover: hover),
 *   radius 12px cards / 8px controls.
 * - better-accessibility: native buttons/inputs/labels, :focus-visible rings,
 *   role="status" live region, errors in role="alert", confirm() before the
 *   destructive Remove, status shown as text + color (never color alone).
 * - better-motion: only a 150ms press scale (0.96) + colour transitions;
 *   everything else instant; transitions disabled under reduced motion.
 *
 * Key UX (user's words): the list shows EVERY saved key in full, each with
 * a Copy button. Adding is append-only — one field, paste, Add — never
 * re-enter existing keys. Per-key Remove and Enable/Disable buttons.
 */

import {
  isSetup,
  setupAdmin,
  verifyAdmin,
  createSession,
  verifySession,
  deleteSession,
  getMcpToken,
  rotateMcpToken,
  sessionCookie,
  clearSessionCookie,
  readSessionCookie,
} from './auth';
import { KeyStore } from './keyStore';
import type { Env } from './types';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

async function authed(request: Request, env: Env): Promise<boolean> {
  const token = readSessionCookie(request);
  return token ? verifySession(env.FIRECRAWL_KEYS_KV, token) : false;
}

/**
 * Login attempts allowed per client IP per minute. The limit itself lives
 * in wrangler.toml ([[ratelimits]] LOGIN_RATE_LIMITER: 5 per 60s); this
 * constant only feeds the Retry-After header, so keep the two in step.
 * Cloudflare counts are approximate and per location — this slows password
 * guessing down, it is not a strict global cap.
 */
const LOGIN_RETRY_AFTER_SECONDS = 60;

/**
 * True when this login attempt may proceed. Checked before the password is
 * verified, so a limited client cannot keep guessing. Keyed on the client
 * IP (cf-connecting-ip, set by Cloudflare); requests without one share a
 * single fallback bucket. No binding (local dev/tests) means no limiting.
 */
async function loginAllowed(request: Request, env: Env): Promise<boolean> {
  const limiter = env.LOGIN_RATE_LIMITER;
  if (!limiter) return true;
  const ip = request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
  const { success } = await limiter.limit({ key: `firecrawl-mcp:login:${ip}` });
  return success;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const data: unknown = await request.json();
    return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function handleDashboardRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const kv = env.FIRECRAWL_KEYS_KV;
  const store = new KeyStore(kv);

  // ---- Pages ----
  if (url.pathname === '/dashboard' && request.method === 'GET') {
    if (!(await isSetup(kv))) return htmlResponse(setupPage());
    if (!(await authed(request, env))) return htmlResponse(loginPage());
    return htmlResponse(dashboardPage());
  }

  // ---- API ----
  if (url.pathname === '/api/status' && request.method === 'GET') {
    return json({ setup: await isSetup(kv) });
  }

  if (url.pathname === '/api/setup' && request.method === 'POST') {
    const body = await readJson(request);
    const password = String(body.password ?? '');
    const confirm = String(body.confirm ?? '');
    if (password !== confirm) return json({ error: 'Passwords do not match.' }, 400);
    try {
      await setupAdmin(kv, password);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : 'Setup failed.' }, 400);
    }
    const token = await createSession(kv);
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token) });
  }

  if (url.pathname === '/api/login' && request.method === 'POST') {
    if (!(await loginAllowed(request, env))) {
      return json(
        { error: 'Too many login attempts. Wait a minute and try again.' },
        429,
        { 'Retry-After': String(LOGIN_RETRY_AFTER_SECONDS) },
      );
    }
    const body = await readJson(request);
    if (!(await verifyAdmin(kv, String(body.password ?? '')))) {
      return json({ error: 'Wrong password.' }, 401);
    }
    const token = await createSession(kv);
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token) });
  }

  if (url.pathname === '/api/logout' && request.method === 'POST') {
    const token = readSessionCookie(request);
    if (token) await deleteSession(kv, token);
    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
  }

  // Authenticated API below.
  if (!(await authed(request, env))) {
    return json({ error: 'Unauthorized. Log in first.' }, 401);
  }

  if (url.pathname === '/api/keys' && request.method === 'GET') {
    return json(await store.list());
  }

  if (url.pathname === '/api/keys' && request.method === 'POST') {
    const body = await readJson(request);
    try {
      const entry = await store.add(String(body.value ?? ''));
      return json(entry, 201);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : 'Could not add key.' }, 400);
    }
  }

  const keyMatch = url.pathname.match(/^\/api\/keys\/([^/]+)$/);
  if (keyMatch) {
    const id = decodeURIComponent(keyMatch[1]);
    if (request.method === 'PATCH') {
      const body = await readJson(request);
      const entry = await store.setEnabled(id, body.enabled === true);
      if (!entry) return json({ error: 'Key not found.' }, 404);
      return json(entry);
    }
    if (request.method === 'DELETE') {
      if (!(await store.remove(id))) return json({ error: 'Key not found.' }, 404);
      return json({ ok: true });
    }
  }

  if (url.pathname === '/api/mcp-token' && request.method === 'GET') {
    return json({ token: await getMcpToken(kv) });
  }

  if (url.pathname === '/api/mcp-token/rotate' && request.method === 'POST') {
    return json({ token: await rotateMcpToken(kv) });
  }

  return json({ error: 'Not found.' }, 404);
}

function htmlResponse(html: string): Response {
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// ---------------------------------------------------------------------------
// Markup + styles
// ---------------------------------------------------------------------------

const STYLES = `
:root {
  --color-bg-page: oklch(0.98 0 0);
  --color-bg-surface: oklch(1 0 0);
  --color-bg-surface-muted: oklch(0.96 0 0);
  --color-text: oklch(0.22 0 0);
  --color-text-secondary: oklch(0.45 0 0);
  --color-border: oklch(0.88 0 0);
  --color-accent: oklch(0.5 0.19 258);
  --color-accent-hover: oklch(0.45 0.19 258);
  --color-on-accent: oklch(1 0 0);
  --color-danger: oklch(0.5 0.2 25);
  --color-danger-hover: oklch(0.45 0.2 25);
  --color-success: oklch(0.45 0.15 150);
  --color-focus: oklch(0.5 0.19 258);
  --radius-card: 12px;
  --radius-control: 8px;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --color-bg-page: oklch(0.18 0 0);
    --color-bg-surface: oklch(0.23 0 0);
    --color-bg-surface-muted: oklch(0.27 0 0);
    --color-text: oklch(0.93 0 0);
    --color-text-secondary: oklch(0.72 0 0);
    --color-border: oklch(0.33 0 0);
    --color-accent: oklch(0.72 0.14 258);
    --color-accent-hover: oklch(0.77 0.13 258);
    --color-on-accent: oklch(0.18 0 0);
    --color-danger: oklch(0.72 0.16 25);
    --color-danger-hover: oklch(0.77 0.15 25);
    --color-success: oklch(0.72 0.13 150);
    --color-focus: oklch(0.72 0.14 258);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html { -webkit-font-smoothing: antialiased; }
body {
  margin: 0;
  background: var(--color-bg-page);
  color: var(--color-text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 1rem;
  line-height: 1.5;
}
.wrap { max-width: 44rem; margin-inline: auto; padding-inline: 16px; padding-block: 32px 48px; }
h1 { font-size: 1.5rem; line-height: 1.2; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
h2 { font-size: 1.125rem; line-height: 1.3; font-weight: 600; margin: 0; }
p { margin: 0; }
.muted { color: var(--color-text-secondary); font-size: 0.875rem; line-height: 1.5; }
section { margin-block-start: 24px; }
.card {
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  padding: 16px;
}
.card > * + * { margin-block-start: 8px; }
.section-label {
  font-size: 0.8125rem; line-height: 1.5; font-weight: 600;
  letter-spacing: 0.05em; color: var(--color-text-secondary); margin: 0 0 8px 0;
}
label { display: block; font-size: 0.875rem; line-height: 1.5; font-weight: 600; margin-block-end: 4px; }
input[type="text"], input[type="password"] {
  width: 100%;
  font: inherit;
  font-size: 1rem;
  line-height: 1.5;
  color: var(--color-text);
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-control);
  padding: 8px 12px;
}
input:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
button, .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  min-height: 40px; padding: 8px 14px;
  font: inherit; font-size: 0.875rem; font-weight: 600; line-height: 1.5;
  color: var(--color-text);
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-control);
  cursor: pointer;
  transition-property: background-color, border-color, transform;
  transition-duration: 150ms;
  transition-timing-function: ease-out;
}
button:disabled { opacity: 0.55; cursor: default; }
@media (hover: hover) {
  button:hover:not(:disabled) { background: var(--color-bg-surface-muted); }
  .btn-primary:hover:not(:disabled) { background: var(--color-accent-hover); }
  .btn-danger:hover:not(:disabled) { background: var(--color-bg-surface-muted); }
}
button:active:not(:disabled) { transform: scale(0.96); }
button:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
.btn-primary { background: var(--color-accent); border-color: transparent; color: var(--color-on-accent); }
.btn-danger { color: var(--color-danger); border-color: var(--color-danger); background: transparent; }
.btn-danger:active:not(:disabled) { color: var(--color-danger-hover); border-color: var(--color-danger-hover); }
.row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
.row > .grow { flex: 1 1 auto; min-width: 0; }
header.top { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.key-list { list-style: none; margin: 0; padding: 0; }
.key-list > * + * { margin-block-start: 8px; }
.key-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px 12px;
  align-items: start;
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  padding: 12px 16px;
}
.key-value {
  font-family: ui-monospace, "SF Mono", "Cascadia Code", Consolas, monospace;
  font-size: 0.875rem; line-height: 1.5;
  overflow-wrap: anywhere;
  min-width: 0;
}
.key-actions { display: flex; gap: 12px; flex-wrap: wrap; }
.key-actions button { min-height: 36px; padding: 6px 12px; }
.status { font-size: 0.8125rem; font-weight: 600; }
.status.on { color: var(--color-success); }
.status.off { color: var(--color-text-secondary); }
.count { font-variant-numeric: tabular-nums; }
code.token {
  font-family: ui-monospace, "SF Mono", "Cascadia Code", Consolas, monospace;
  font-size: 0.875rem; overflow-wrap: anywhere;
}
.feedback { min-height: 1.5em; }
.error { color: var(--color-danger); }
@media (max-width: 560px) {
  .key-row { grid-template-columns: minmax(0, 1fr); }
  .wrap { padding-block: 24px 40px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; }
}
`;

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLES}</style>
</head>
<body>
<main class="wrap">${body}</main>
</body>
</html>`;
}

function setupPage(): string {
  return shell(
    'Set up — Firecrawl MCP',
    `<h1>Firecrawl MCP — first run</h1>
    <section class="card" aria-labelledby="setup-heading">
      <h2 id="setup-heading">Set admin password</h2>
      <p class="muted">This password protects the dashboard. Only its hash is stored — never the password itself.</p>
      <form id="setup-form">
        <div>
          <label for="password">Admin password</label>
          <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
        </div>
        <div style="margin-block-start: 8px;">
          <label for="confirm">Confirm password</label>
          <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required>
        </div>
        <p id="setup-error" class="error" role="alert" hidden></p>
        <div style="margin-block-start: 16px;">
          <button class="btn-primary" type="submit">Set password and continue</button>
        </div>
      </form>
      <p id="setup-status" class="feedback muted" role="status"></p>
    </section>
    <noscript><p class="error">This dashboard needs JavaScript enabled.</p></noscript>
    <script>
      document.getElementById('setup-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const password = document.getElementById('password').value;
        const confirm = document.getElementById('confirm').value;
        const err = document.getElementById('setup-error');
        err.hidden = true;
        const res = await fetch('/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password, confirm }) });
        if (!res.ok) { const data = await res.json().catch(() => ({})); err.textContent = data.error || 'Setup failed.'; err.hidden = false; return; }
        location.reload();
      });
    </script>`,
  );
}

function loginPage(): string {
  return shell(
    'Log in — Firecrawl MCP',
    `<h1>Firecrawl MCP</h1>
    <section class="card" aria-labelledby="login-heading">
      <h2 id="login-heading">Log in</h2>
      <form id="login-form">
        <div>
          <label for="password">Admin password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required>
        </div>
        <p id="login-error" class="error" role="alert" hidden></p>
        <div style="margin-block-start: 16px;">
          <button class="btn-primary" type="submit">Log in</button>
        </div>
      </form>
      <p id="login-status" class="feedback muted" role="status"></p>
    </section>
    <noscript><p class="error">This dashboard needs JavaScript enabled.</p></noscript>
    <script>
      document.getElementById('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const password = document.getElementById('password').value;
        const err = document.getElementById('login-error');
        err.hidden = true;
        const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          err.textContent = data.error || 'Wrong password.';
          err.hidden = false;
          return;
        }
        location.reload();
      });
    </script>`,
  );
}

function dashboardPage(): string {
  return shell(
    'Dashboard — Firecrawl MCP',
    `<header class="top">
      <h1>Firecrawl MCP</h1>
      <button id="logout-btn" type="button">Log out</button>
    </header>
    <p class="feedback muted" id="feedback" role="status"></p>

    <section aria-labelledby="token-heading">
      <p class="section-label" id="token-heading">MCP token</p>
      <div class="card">
        <p class="muted">Paste this bearer token into your MCP client config for the <code>/mcp</code> endpoint. Keep it private — anyone with it can use your Firecrawl keys.</p>
        <p><code class="token" id="mcp-token" dir="ltr">Loading…</code></p>
        <div class="row">
          <button id="copy-token-btn" type="button">Copy token</button>
          <button id="rotate-token-btn" type="button">Regenerate token</button>
        </div>
      </div>
    </section>

    <section aria-labelledby="add-heading">
      <p class="section-label" id="add-heading">Add key</p>
      <div class="card">
        <form id="add-form">
          <label for="new-key">New Firecrawl API key</label>
          <div class="row">
            <span class="grow"><input id="new-key" name="new-key" type="text" placeholder="fc-…" autocomplete="off" spellcheck="false" required></span>
            <button class="btn-primary" type="submit">Add key</button>
          </div>
        </form>
        <p class="muted">Keys are stored in KV — never in code or Worker secrets. Add one key per Firecrawl account: credits are per account, so keys from the same account share one quota.</p>
      </div>
    </section>

    <section aria-labelledby="keys-heading">
      <p class="section-label" id="keys-heading">Saved keys (<span class="count" id="key-count">0</span>)</p>
      <ul class="key-list" id="key-list"></ul>
      <p class="muted" id="empty-state" hidden>No keys yet — add your first key above.</p>
    </section>

    <noscript><p class="error">This dashboard needs JavaScript enabled.</p></noscript>
    <script>
      const feedback = document.getElementById('feedback');
      function announce(msg) { feedback.textContent = msg; }
      async function api(path, opts) {
        const res = await fetch(path, opts);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('Request failed: ' + res.status));
        return data;
      }
      function copyText(text, btn, doneLabel) {
        navigator.clipboard.writeText(text).then(() => {
          const original = btn.textContent;
          btn.textContent = doneLabel || 'Copied';
          announce('Copied to clipboard.');
          setTimeout(() => { btn.textContent = original; }, 1500);
        }).catch(() => { announce('Copy failed — select the text manually.'); });
      }
      async function loadToken() {
        const data = await api('/api/mcp-token');
        document.getElementById('mcp-token').textContent = data.token || '—';
      }
      async function loadKeys() {
        const keys = await api('/api/keys');
        const list = document.getElementById('key-list');
        list.textContent = '';
        document.getElementById('key-count').textContent = String(keys.length);
        document.getElementById('empty-state').hidden = keys.length !== 0;
        keys.forEach((key) => {
          const li = document.createElement('li');
          li.className = 'key-row';
          const value = document.createElement('div');
          const code = document.createElement('code');
          code.className = 'key-value';
          code.dir = 'ltr';
          const bdi = document.createElement('bdi');
          bdi.textContent = key.value;
          code.appendChild(bdi);
          value.appendChild(code);
          const status = document.createElement('p');
          status.className = 'status ' + (key.enabled ? 'on' : 'off');
          status.textContent = key.enabled ? 'Enabled' : 'Disabled';
          value.appendChild(status);
          const actions = document.createElement('div');
          actions.className = 'key-actions';
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.textContent = 'Copy';
          copyBtn.addEventListener('click', () => copyText(key.value, copyBtn));
          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.textContent = key.enabled ? 'Disable' : 'Enable';
          toggleBtn.addEventListener('click', async () => {
            await api('/api/keys/' + encodeURIComponent(key.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !key.enabled }) });
            announce(key.enabled ? 'Key disabled.' : 'Key enabled.');
            loadKeys();
          });
          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'btn-danger';
          removeBtn.textContent = 'Remove';
          removeBtn.addEventListener('click', async () => {
            if (!confirm('Remove this key? The MCP server will stop using it.')) return;
            await api('/api/keys/' + encodeURIComponent(key.id), { method: 'DELETE' });
            announce('Key removed.');
            loadKeys();
          });
          actions.appendChild(copyBtn);
          actions.appendChild(toggleBtn);
          actions.appendChild(removeBtn);
          li.appendChild(value);
          li.appendChild(actions);
          list.appendChild(li);
        });
      }
      document.getElementById('add-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('new-key');
        const value = input.value.trim();
        if (!value) return;
        try {
          await api('/api/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value }) });
          input.value = '';
          announce('Key added.');
          loadKeys();
        } catch (err) { announce(err.message); }
      });
      document.getElementById('copy-token-btn').addEventListener('click', (e) => {
        copyText(document.getElementById('mcp-token').textContent, e.currentTarget, 'Copied');
      });
      document.getElementById('rotate-token-btn').addEventListener('click', async () => {
        if (!confirm('Regenerate the MCP token? The old token stops working immediately — update your MCP client config.')) return;
        const data = await api('/api/mcp-token/rotate', { method: 'POST' });
        document.getElementById('mcp-token').textContent = data.token;
        announce('MCP token regenerated.');
      });
      document.getElementById('logout-btn').addEventListener('click', async () => {
        await fetch('/api/logout', { method: 'POST' });
        location.reload();
      });
      loadToken().catch((err) => announce(err.message));
      loadKeys().catch((err) => announce(err.message));
    </script>`,
  );
}
