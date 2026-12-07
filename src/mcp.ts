/**
 * MCP endpoint: a stateless Streamable HTTP server (WebStandard transport,
 * the SDK's Worker-native transport) protected by the KV-stored bearer token.
 *
 * A fresh server + transport is created per request (stateless mode), so no
 * session state survives between calls. Each tool call rotates through the
 * enabled KV keys via FirecrawlClient.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { KeyStore } from './keyStore';
import { FirecrawlClient } from './firecrawl';
import { registerFirecrawlTools } from './tools';
import { verifyMcpToken } from './auth';
import type { Env } from './types';

export function buildMcpServer(env: Env, fetchFn: typeof fetch = fetch): McpServer {
  const store = new KeyStore(env.FIRECRAWL_KEYS_KV);
  const client = new FirecrawlClient(store, fetchFn);
  const server = new McpServer({ name: 'firecrawl-multi-key', version: '0.1.0' });
  registerFirecrawlTools(server, client);
  return server;
}

/** Handle one /mcp request: bearer check, then the MCP transport. */
export async function handleMcpRequest(request: Request, env: Env, fetchFn: typeof fetch = fetch): Promise<Response> {
  const auth = request.headers.get('Authorization') ?? '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (!(await verifyMcpToken(env.FIRECRAWL_KEYS_KV, token))) {
    return new Response(JSON.stringify({ error: 'Unauthorized. Send the MCP token from the dashboard as a Bearer token.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const server = buildMcpServer(env, fetchFn);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true, // single JSON responses instead of SSE streams
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => undefined);
  }
}
