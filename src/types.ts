/** Worker environment bindings. Upstream keys live in KV only. */
export type Env = {
  FIRECRAWL_KEYS_KV: KVNamespace;
  SCRAPE_SERVICE_TOKEN?: string;
  SCRAPE_ALLOWED_HOSTS?: string;
};
