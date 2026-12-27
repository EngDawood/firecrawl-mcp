# firecrawl-multi-key-mcp

A Cloudflare Worker that serves a **Firecrawl MCP server (Streamable HTTP)**
rotating across **multiple Firecrawl API keys from different accounts**,
with a **dashboard UI** to manage the keys.

- **Upstream Firecrawl keys** live only in Cloudflare KV and are added
  through the dashboard. The optional REST endpoint uses a separate Worker
  secret to authenticate its clients.
- Dashboard (`GET /dashboard`): lists **every saved key in full** (with a Copy
  button each), append-only Add (one field, paste, Add — never re-enter old
  keys), per-key Remove and Enable/Disable.
- Dashboard login: first visit sets an admin password (only a salted SHA-256
  hash is stored in KV); later visits log in with a session cookie. Login
  attempts are rate limited (5 per minute per client IP, `429` +
  `Retry-After` after that) via Cloudflare's Workers Rate Limiting binding.
- MCP endpoint (`POST /mcp`, Streamable HTTP, stateless): protected by a
  bearer token generated at setup, stored in KV, shown in the dashboard for
  the MCP client config. Requests without it get `401`.
- **Firecrawl v2 API only** (`https://api.firecrawl.dev/v2`). v1 shut down
  10 Dec 2026.
- 26 tools — the same set as the original multi-key server (see below).

## Origin

This is a migration of
[lucian-voss/firecrawl-mcp-multiple-keys](https://github.com/lucian-voss/firecrawl-mcp-multiple-keys)
(MIT), a fork of the official Firecrawl MCP server with multi-key rotation.
The original is a Node.js server (stdio / HTTP, FastMCP, keys from env vars)
and cannot run on a Worker, so the migration is a **clean-room
reimplementation** of its design for the Workers runtime: same 26 tool names,
same round-robin + failover + per-key job-affinity behavior, new KV-backed
key store, new dashboard, new bearer-token auth. No code was copied from the
original checkout. Borrowed design is credited in [THIRD_PARTY.md](THIRD_PARTY.md).

Differences from the original:

| Area | Original | This Worker |
| --- | --- | --- |
| Runtime | Node.js (stdio / HTTP) | Cloudflare Worker `fetch` handler |
| MCP transport | FastMCP httpStream | MCP TS SDK `WebStandardStreamableHTTPServerTransport` (stateless, JSON responses) |
| Keys | `FIRECRAWL_API_KEYS` env var | KV only, managed in the dashboard |
| Dashboard | none | `/dashboard` (password + session cookie) |
| MCP auth | Firecrawl OAuth / header key | Bearer token from KV |
| Failover | retries the same key | fails over to the **next** key on 429 / 402 / 408 / 5xx / timeout |

## Architecture

```
MCP client ── Bearer token ──> POST /mcp ──> McpServer (26 tools)
                                          └─> FirecrawlClient ──> api.firecrawl.dev/v2
                                                │  round-robin across enabled keys
                                                │  failover to next key on retryable error
                                                │  affinity: job stays with creating key
                                          └─> KeyStore ──> KV: keys[]
Browser ── session cookie ──> GET /dashboard ──> dashboard HTML + /api/* (keys, token)
                                └─> KV: admin {salt, hash}, sessions:<id>, mcp_token
```

KV layout (single namespace, binding `FIRECRAWL_KEYS_KV`):

| KV key | Value |
| --- | --- |
| `keys` | JSON array `[{ id, value, enabled, createdAt }]` |
| `admin` | JSON `{ salt, hash }` (salted SHA-256 of the admin password) |
| `sessions:<token>` | JSON `{ createdAt, expiresAt }` (30 days) |
| `mcp_token` | `mcp_<random>` bearer token |

## Tools (26)

| Tool | v2 endpoint |
| --- | --- |
| `firecrawl_scrape` | `POST /scrape` |
| `firecrawl_map` | `POST /map` |
| `firecrawl_search` | `POST /search` |
| `firecrawl_search_feedback` | `POST /search/{id}/feedback` |
| `firecrawl_feedback` | `POST /feedback` |
| `firecrawl_crawl` | `POST /crawl` |
| `firecrawl_check_crawl_status` | `GET /crawl/{id}` |
| `firecrawl_extract` | `POST /extract` (upstream deprecates it in favour of `agent`; kept for parity) |
| `firecrawl_agent` | `POST /agent` |
| `firecrawl_agent_status` | `GET /agent/{id}` |
| `firecrawl_interact` | `POST /scrape/{scrapeId}/interact` or `POST /interact` |
| `firecrawl_interact_stop` | `DELETE /scrape/{scrapeId}/interact` or `DELETE /interact/{id}` |
| `firecrawl_parse` | `POST /parse` (URL or base64 file upload) |
| `firecrawl_monitor_create` / `_list` / `_get` / `_update` / `_delete` / `_run` / `_checks` / `_check` | `POST|GET|PATCH|DELETE /monitor…` |
| `firecrawl_research_search_papers` / `_inspect_paper` / `_related_papers` / `_read_paper` | `GET /search/research/papers…` (`_read_paper` shares the inspect endpoint) |
| `firecrawl_research_search_github` | `POST /search/developer` |

Extra Firecrawl options pass through: tool schemas accept the documented
fields plus any extra options, which are forwarded to the API unchanged.

Rotation rules:

- Each independent call starts at the next key in round-robin order.
- On a retryable failure (429, 402, 408, 5xx, network error, timeout) the
  call fails over to the next enabled key, honouring `Retry-After` (capped at
  10s). Permanent errors (400, 401, 403, 404, 422) fail immediately.
- Follow-ups for a resource created by a call (crawl, agent, monitor, scrape
  session, …) always reuse the key that created it — never probe another
  account's key for it. If that key was removed or disabled, the call fails
  with a clear error.

## Deploy

```bash
# 1. Log in to Cloudflare (once)
npx wrangler login

# 2. Create the KV namespace (once) — note the id it prints
npx wrangler kv namespace create FIRECRAWL_KEYS_KV

# 3. Put that id into wrangler.toml, replacing the placeholder
#    00000000000000000000000000000000

# 4. Deploy
npm run deploy
# -> https://firecrawl-multi-key-mcp.<your-subdomain>.workers.dev
```

Then, in the browser:

1. Open `https://<your-worker>/dashboard`.
2. **First run:** set the admin password (min. 8 characters). This also
   generates the MCP token.
3. Copy the **MCP token** shown on the dashboard.
4. **Add keys:** paste one Firecrawl API key per line via the Add field and
   hit **Add key**. Repeat for each account. Existing keys stay put — adding
   never asks for them again.
5. Point the MCP client at the Worker:

```json
{
  "mcpServers": {
    "firecrawl": {
      "url": "https://firecrawl-multi-key-mcp.<your-subdomain>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer <token from the dashboard>" }
    }
  }
}
```

Later visits to `/dashboard` ask for the admin password. The **Regenerate
token** button replaces the MCP token (the old one stops working at once).

## Optional REST scrape endpoint

`POST /v2/scrape` accepts `application/json` with `url`, optional `formats`
(`markdown`, `rawHtml`, `html`; default `markdown`), and optional `waitFor`
(0–10000 ms). It returns `{ "success": true, "data": { "markdown": "..." } }`
with the content fields supplied by upstream, or a non-2xx response with
`{ "success": false, "error": "..." }`. No other REST routes, custom request
headers, browser actions, or arbitrary Firecrawl options are exposed.

Set `SCRAPE_SERVICE_TOKEN` as a Worker secret: a separately generated 32-byte
random value encoded as 64 lowercase hex characters. Send it only in
`Authorization: Bearer <token>`. It is not the dashboard or MCP token, and
is not accepted at `/mcp`. Set `SCRAPE_ALLOWED_HOSTS` as a comma-separated
runtime variable of exact destination hostnames, without schemes, paths, or
wildcards. Use hosts you are authorized to scrape. The route stays off until
both are set and only accepts initial HTTPS URLs on those hosts. Firecrawl
handles any redirects on the destination side.

REST uses the existing enabled KV key pool in round-robin order. It tries the
next key only after a Firecrawl `402` or `429`, not after an ambiguous or
access-denied result. Successful calls still use hosted Firecrawl credits.
MCP and dashboard behavior are unchanged. An unauthenticated POST should
get `401` once configured; an authenticated POST with `{}` should get `400`.
Neither check initiates a scrape.

## Local development

```bash
npm install
npm test          # vitest, mocked Firecrawl — no live calls, no credits
npm run typecheck # tsc --noEmit
npm run dev       # wrangler dev --local (miniflare KV), http://localhost:8787
```

## Security notes

- **Do not commit credentials.** Put the REST service token in the Worker’s
  secret binding, and add upstream keys only in the dashboard. The KV id in
  `wrangler.toml` is not a credential.
- **Keys are shown in full in the dashboard by design** (the user asked for
  visible keys with Copy buttons). Anyone with the admin password can see
  them — keep the password private. Login attempts are rate limited to
  5 per minute per client IP (`LOGIN_RATE_LIMITER` in `wrangler.toml`);
  Cloudflare's counts are approximate and per location, so this slows
  guessing down rather than capping it strictly. The `namespace_id` in
  `wrangler.toml` must be unique within the Cloudflare account — change
  it if another Worker already uses it.
- **Firecrawl credits are per-account, not per-key.** Two keys from the same
  account share one quota. Multi-key rotation only multiplies quota when the
  keys come from **different Firecrawl accounts** with independent balances.
- Removing or disabling the key that created a crawl/agent/monitor breaks
  follow-up calls for that resource (by design — the API will not serve
  another account's job).

## Dashboard design

The dashboard is plain HTML/CSS/JS served by the Worker (no framework, no
CDN). It follows the jakubkrehel `better-*` skills: semantic oklch tokens
with light/dark via `prefers-color-scheme`, system font stack, 16px inputs,
native buttons/inputs/labels, visible `:focus-visible` rings, `role="status"`
live region for feedback, `confirm()` before destructive Remove, and only a
150ms press scale for motion (disabled under reduced motion).

## License

MIT. See [THIRD_PARTY.md](THIRD_PARTY.md) for borrowed design credits.
