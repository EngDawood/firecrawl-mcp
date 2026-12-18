/**
 * Cloudflare Worker entry point.
 *
 * Routes:
 *   /            -> redirect to /dashboard
 *   /dashboard   -> key-management dashboard (setup / login / app)
 *   /api/*       -> dashboard JSON API
 *   /mcp         -> Firecrawl MCP server (Streamable HTTP, bearer token)
 *   /v2/scrape   -> REST single-page scrape (separate service token)
 *
 * Upstream keys, dashboard authentication and the MCP token live in KV.
 */

import { handleDashboardRequest } from './dashboard';
import { handleMcpRequest } from './mcp';
import { handleRestScrape } from './rest';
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
    if (url.pathname === '/v2/scrape') {
      return handleRestScrape(request, env);
    }
    if (url.pathname === '/mcp') {
      return handleMcpRequest(request, env);
    }
    return new Response('Not found.', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
