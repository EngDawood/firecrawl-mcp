# Third-party credits

This project is a clean-room reimplementation for Cloudflare Workers. No
source code was copied from the projects below; the listed design ideas are
borrowed under their MIT licences.

## lucian-voss/firecrawl-mcp-multiple-keys (MIT)

- Repo: https://github.com/lucian-voss/firecrawl-mcp-multiple-keys
- License: MIT
- Borrowed design: the 26 Firecrawl MCP tool names and descriptions; the
  multi-key model itself — `FIRECRAWL_API_KEYS` as a key pool, round-robin
  selection, retry handling with a budget and `Retry-After` support, and
  per-resource key affinity (a crawl/agent/monitor/scrape job stays with the
  key that created it, recorded from successful responses).
- One deliberate difference: on a retryable failure this Worker fails over
  to the **next** key; the original retried the same key.

## themuuln/firecrawl-pool (MIT)

- Package: `firecrawl-pool` (npm), https://glama.ai/mcp/servers/themuuln/firecrawl-pool-proxy
- License: MIT
- Borrowed design: the multi-key failover concept — try the next key when
  one is exhausted (HTTP 402), and the note that Firecrawl credits are
  per-account, so pooling only helps across different accounts.

## mendableai/firecrawl-mcp-server (MIT)

- Repo: https://github.com/mendableai/firecrawl-mcp-server
- License: MIT
- The upstream official Firecrawl MCP server that both projects above build
  on. Tool names and the v2 endpoint mapping follow its public API surface.

## @modelcontextprotocol/sdk (MIT)

- Package: `@modelcontextprotocol/sdk`
- License: MIT
- The MCP TypeScript SDK. The Worker uses its `McpServer` and the
  `WebStandardStreamableHTTPServerTransport` (stateless, JSON responses).
