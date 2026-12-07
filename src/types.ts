/** Worker environment bindings. No secrets: keys live in KV only. */
export type Env = {
  FIRECRAWL_KEYS_KV: KVNamespace;
};
