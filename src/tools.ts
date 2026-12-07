/**
 * The 26 Firecrawl MCP tools, as thin wrappers over the Firecrawl v2 REST API.
 *
 * Tool names match the original lucian-voss/firecrawl-mcp-multiple-keys
 * server (which gets them from the upstream firecrawl-mcp package), so
 * existing MCP clients keep working. Each tool forwards its arguments to
 * the matching v2 endpoint; extra Firecrawl options pass through untouched
 * (schemas are `.passthrough()`).
 *
 * Affinity (borrowed design): follow-up calls for a crawl/agent/monitor/etc.
 * reuse the key that created the resource; ids are remembered from
 * successful responses. See src/firecrawl.ts.
 *
 * Endpoints verified against the live v2 reference
 * (docs.firecrawl.dev/api-reference/v2-openapi.json).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FirecrawlClient } from './firecrawl';

export type ToolHandler = (client: FirecrawlClient, args: Record<string, unknown>) => Promise<unknown>;

export type ToolDef = {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  handler: ToolHandler;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function nested(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Copy of args without the given keys (path params are not part of the body). */
function without(args: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (!keys.includes(k) && v !== undefined) out[k] = v;
  }
  return out;
}

/** Build a query string from the remaining args (GET endpoints). */
function queryOf(args: Record<string, unknown>, ...exclude: string[]): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) {
    if (exclude.includes(k) || v === undefined || v === null) continue;
    params.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/** Which affinity resource a follow-up call addresses, from tool + args. */
export function requestedResource(name: string, args: Record<string, unknown>): string | undefined {
  let kind: string | undefined;
  let id: unknown;
  if (name === 'firecrawl_check_crawl_status') [kind, id] = ['crawl', args.id];
  else if (name === 'firecrawl_agent_status') [kind, id] = ['agent', args.id];
  else if (name === 'firecrawl_agent') [kind, id] = ['thread', args.threadId];
  else if (name.startsWith('firecrawl_interact')) [kind, id] = ['scrape', args.scrapeId];
  else if (name.startsWith('firecrawl_monitor_') && !['firecrawl_monitor_create', 'firecrawl_monitor_list'].includes(name)) [kind, id] = ['monitor', args.id];
  else if (name === 'firecrawl_parse') [kind, id] = ['upload', args.uploadRef];
  else if (name === 'firecrawl_search_feedback') [kind, id] = ['search', args.searchId];
  else if (name === 'firecrawl_feedback') [kind, id] = [String(args.endpoint), args.jobId];
  return kind && typeof id === 'string' && id ? `${kind}:${id}` : undefined;
}

/** Which affinity resource(s) a successful response creates. */
export function rememberFrom(name: string, json: unknown): string | string[] | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const one = (kind: string, id: unknown): string | undefined => {
    const s = asStr(id);
    return s ? `${kind}:${s}` : undefined;
  };
  switch (name) {
    case 'firecrawl_crawl':
      return one('crawl', nested(json, ['id']));
    case 'firecrawl_agent':
    case 'firecrawl_agent_status': {
      const out = [
        one('agent', nested(json, ['id']) ?? nested(json, ['jobId'])),
        one('thread', nested(json, ['threadId'])),
      ].filter((x): x is string => !!x);
      return out.length ? out : undefined;
    }
    case 'firecrawl_interact':
      return one('scrape', nested(json, ['scrapeId']));
    case 'firecrawl_scrape':
      return one('scrape', nested(json, ['metadata', 'scrapeId']) ?? nested(json, ['data', 'metadata', 'scrapeId']));
    case 'firecrawl_parse': {
      const out = [
        one('upload', nested(json, ['uploadRef']) ?? nested(json, ['nextToolCall', 'arguments', 'uploadRef'])),
        one('scrape', nested(json, ['metadata', 'scrapeId']) ?? nested(json, ['data', 'metadata', 'scrapeId'])),
      ].filter((x): x is string => !!x);
      return out.length ? out : undefined;
    }
    case 'firecrawl_search':
      return one('search', nested(json, ['id']));
    case 'firecrawl_map':
      return one('map', nested(json, ['id']) ?? nested(json, ['jobId']));
    case 'firecrawl_monitor_create':
      return one(
        'monitor',
        nested(json, ['id']) ?? nested(json, ['monitor', 'id']) ?? nested(json, ['data', 'id']) ?? nested(json, ['data', 'monitor', 'id']),
      );
    case 'firecrawl_monitor_list': {
      const monitors = nested(json, ['monitors']) ?? nested(json, ['data', 'monitors']) ?? nested(json, ['data']);
      if (!Array.isArray(monitors)) return undefined;
      const out = monitors
        .map((item) => one('monitor', (item as Record<string, unknown>)?.id))
        .filter((x): x is string => !!x);
      return out.length ? out : undefined;
    }
    default:
      return undefined;
  }
}

/** One call through the rotating client, with affinity wired in. */
async function callTool(
  client: FirecrawlClient,
  name: string,
  args: Record<string, unknown>,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<unknown> {
  return client.call({
    method,
    path,
    body,
    resource: requestedResource(name, args),
    rememberResource: (json) => rememberFrom(name, json),
  });
}

// ---------------------------------------------------------------------------
// Tool table
// ---------------------------------------------------------------------------

const S = {
  scrape: z
    .object({ url: z.string().describe('URL to scrape') })
    .passthrough(),
  map: z
    .object({ url: z.string().describe('Base URL to map') })
    .passthrough(),
  search: z
    .object({ query: z.string().describe('Search query') })
    .passthrough(),
  crawl: z
    .object({ url: z.string().describe('Base URL to crawl') })
    .passthrough(),
  byId: z
    .object({ id: z.string().describe('Job/resource id') })
    .passthrough(),
  open: z.object({}).passthrough(),
};

export const FIRECRAWL_TOOLS: ToolDef[] = [
  {
    name: 'firecrawl_scrape',
    description: 'Scrape a single URL into Markdown, JSON, HTML, links or a screenshot.',
    schema: S.scrape,
    handler: (c, a) => callTool(c, 'firecrawl_scrape', a, 'POST', '/scrape', a),
  },
  {
    name: 'firecrawl_map',
    description: 'Discover the URLs on a website (sitemap, links, search) without scraping content.',
    schema: S.map,
    handler: (c, a) => callTool(c, 'firecrawl_map', a, 'POST', '/map', a),
  },
  {
    name: 'firecrawl_search',
    description: 'Search the web (web, news, images) and optionally scrape each result.',
    schema: S.search,
    handler: (c, a) => callTool(c, 'firecrawl_search', a, 'POST', '/search', a),
  },
  {
    name: 'firecrawl_search_feedback',
    description: 'Send feedback for a previous Firecrawl search result.',
    schema: z.object({ searchId: z.string() }).passthrough(),
    handler: (c, a) =>
      callTool(c, 'firecrawl_search_feedback', a, 'POST', `/search/${a.searchId}/feedback`, without(a, 'searchId')),
  },
  {
    name: 'firecrawl_feedback',
    description: 'Send generic endpoint feedback for scrape, parse, map or search jobs.',
    schema: z.object({ endpoint: z.string(), jobId: z.string() }).passthrough(),
    handler: (c, a) => callTool(c, 'firecrawl_feedback', a, 'POST', '/feedback', a),
  },
  {
    name: 'firecrawl_crawl',
    description: 'Crawl a site and scrape many pages. Async — returns a job id; poll with firecrawl_check_crawl_status.',
    schema: S.crawl,
    handler: (c, a) => callTool(c, 'firecrawl_crawl', a, 'POST', '/crawl', a),
  },
  {
    name: 'firecrawl_check_crawl_status',
    description: 'Check a crawl job status and collect its results.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_check_crawl_status', a, 'GET', `/crawl/${a.id}`),
  },
  {
    name: 'firecrawl_extract',
    description: 'LLM-powered structured extraction across one or many URLs. Prefer firecrawl_agent for new work.',
    schema: z.object({ urls: z.array(z.string()).optional(), prompt: z.string().optional() }).passthrough(),
    handler: (c, a) => callTool(c, 'firecrawl_extract', a, 'POST', '/extract', a),
  },
  {
    name: 'firecrawl_agent',
    description: 'Start an autonomous web research agent job: describe the data, it searches and extracts it.',
    schema: S.open,
    handler: (c, a) => callTool(c, 'firecrawl_agent', a, 'POST', '/agent', a),
  },
  {
    name: 'firecrawl_agent_status',
    description: 'Poll an agent job until it completes.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_agent_status', a, 'GET', `/agent/${a.id}`),
  },
  {
    name: 'firecrawl_interact',
    description: 'Interact with a page in a browser session (prompt or actions), continuing a scrape by scrapeId or starting a new session.',
    schema: z.object({ scrapeId: z.string().optional() }).passthrough(),
    handler: (c, a) => {
      const scrapeId = asStr(a.scrapeId);
      const body = without(a, 'scrapeId');
      return scrapeId
        ? callTool(c, 'firecrawl_interact', a, 'POST', `/scrape/${scrapeId}/interact`, body)
        : callTool(c, 'firecrawl_interact', a, 'POST', '/interact', body);
    },
  },
  {
    name: 'firecrawl_interact_stop',
    description: 'Stop a browser interaction session.',
    schema: z.object({ scrapeId: z.string().optional(), id: z.string().optional() }).passthrough(),
    handler: (c, a) => {
      const scrapeId = asStr(a.scrapeId);
      const id = asStr(a.id);
      if (scrapeId) return callTool(c, 'firecrawl_interact_stop', a, 'DELETE', `/scrape/${scrapeId}/interact`);
      if (id) return callTool(c, 'firecrawl_interact_stop', a, 'DELETE', `/interact/${id}`);
      throw new Error('firecrawl_interact_stop needs scrapeId or id.');
    },
  },
  {
    name: 'firecrawl_parse',
    description: 'Parse an uploaded document (PDF, DOCX, …) or a public document URL into Markdown or JSON.',
    schema: z.object({ url: z.string().optional(), fileBase64: z.string().optional(), filename: z.string().optional() }).passthrough(),
    handler: (c, a) => {
      const fileBase64 = asStr(a.fileBase64);
      if (fileBase64) {
        const bytes = Uint8Array.from(atob(fileBase64), (ch) => ch.charCodeAt(0));
        const form = new FormData();
        form.append('file', new File([bytes], asStr(a.filename) ?? 'upload.pdf'));
        for (const [k, v] of Object.entries(without(a, 'fileBase64', 'filename'))) {
          if (v !== undefined) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
        return callTool(c, 'firecrawl_parse', a, 'POST', '/parse', form);
      }
      return callTool(c, 'firecrawl_parse', a, 'POST', '/parse', a);
    },
  },
  {
    name: 'firecrawl_monitor_create',
    description: 'Create a recurring monitor for pages or searches.',
    schema: S.open,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_create', a, 'POST', '/monitor', a),
  },
  {
    name: 'firecrawl_monitor_list',
    description: 'List monitors.',
    schema: S.open,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_list', a, 'GET', '/monitor'),
  },
  {
    name: 'firecrawl_monitor_get',
    description: 'Get one monitor.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_get', a, 'GET', `/monitor/${a.id}`),
  },
  {
    name: 'firecrawl_monitor_update',
    description: 'Update one monitor.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_update', a, 'PATCH', `/monitor/${a.id}`, without(a, 'id')),
  },
  {
    name: 'firecrawl_monitor_delete',
    description: 'Delete one monitor.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_delete', a, 'DELETE', `/monitor/${a.id}`),
  },
  {
    name: 'firecrawl_monitor_run',
    description: 'Trigger a monitor check immediately.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_run', a, 'POST', `/monitor/${a.id}/run`, {}),
  },
  {
    name: 'firecrawl_monitor_checks',
    description: 'List historical monitor checks.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_monitor_checks', a, 'GET', `/monitor/${a.id}/checks`),
  },
  {
    name: 'firecrawl_monitor_check',
    description: 'Inspect one monitor check and its page diffs.',
    schema: z.object({ id: z.string(), checkId: z.string() }).passthrough(),
    handler: (c, a) => callTool(c, 'firecrawl_monitor_check', a, 'GET', `/monitor/${a.id}/checks/${a.checkId}`),
  },
  {
    name: 'firecrawl_research_search_papers',
    description: 'Search research papers by topic (Firecrawl Research Index).',
    schema: z.object({ query: z.string() }).passthrough(),
    handler: (c, a) => callTool(c, 'firecrawl_research_search_papers', a, 'GET', `/search/research/papers${queryOf(a)}`),
  },
  {
    name: 'firecrawl_research_inspect_paper',
    description: 'Fetch metadata for one research paper.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_research_inspect_paper', a, 'GET', `/search/research/papers/${a.id}`),
  },
  {
    name: 'firecrawl_research_related_papers',
    description: 'Expand from a seed paper through citation-graph similarity.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_research_related_papers', a, 'GET', `/search/research/papers/${a.id}/similar`),
  },
  {
    name: 'firecrawl_research_read_paper',
    description: 'Read relevant full-text passages of one research paper.',
    schema: S.byId,
    handler: (c, a) => callTool(c, 'firecrawl_research_read_paper', a, 'GET', `/search/research/papers/${a.id}`),
  },
  {
    name: 'firecrawl_research_search_github',
    description: 'Search GitHub issues, pull requests and readmes (developer index).',
    schema: z.object({ query: z.string() }).passthrough(),
    handler: (c, a) => callTool(c, 'firecrawl_research_search_github', a, 'POST', '/search/developer', a),
  },
];

/** Register all Firecrawl tools on an MCP server. */
export function registerFirecrawlTools(server: McpServer, client: FirecrawlClient): void {
  for (const tool of FIRECRAWL_TOOLS) {
    // registerTool (not tool()): tool() only accepts raw shapes, while the
    // tool schemas here are full Zod objects with .passthrough().
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.schema },
      async (args) => {
        const json = await tool.handler(client, args as Record<string, unknown>);
        const structured =
          json !== null && typeof json === 'object' && !Array.isArray(json)
            ? (json as Record<string, unknown>)
            : { value: json };
        return {
          content: [{ type: 'text', text: typeof json === 'string' ? json : JSON.stringify(json, null, 2) }],
          structuredContent: structured,
        };
      },
    );
  }
}
