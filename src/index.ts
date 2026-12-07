/**
 * Cloudflare Worker entry point.
 *
 * Routes:
 *   /            -> redirect to /dashboard
 *   /dashboard   -> key-management dashboard (setup / login / app)
 *   /api/*       -> dashboard JSON API
 *   /mcp         -> Firecrawl MCP server (Streamable HTTP, bearer token)
 *
 * No Worker secrets: keys, the admin password hash, sessions and the MCP
 * token all live in the FIRECRAWL_KEYS_KV namespace.
 */

import { handleDashboardRequest } from './dashboard';
import { handleMcpRequest } from './mcp';
import type { Env } from './types';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/') {
      return Response.redirect(new URL('/dashboard', url).toString(), 302);
    }
    if (url.pathname === '/dashboard' || url.pathname.startsWith('/api/')) {
      return handleDashboardRequest(request, env);
    }
    if (url.pathname === '/mcp') {
      return handleMcpRequest(request, env);
    }
    return new Response('Not found.', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
