/** Worker environment bindings. Upstream keys live in KV only. */

/**
 * Structural type for Cloudflare's Workers Rate Limiting binding
 * (https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
 * Declared locally so the code does not depend on a workers-types version
 * that exports `RateLimit`.
 */
export type RateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

export type Env = {
  FIRECRAWL_KEYS_KV: KVNamespace;
  SCRAPE_SERVICE_TOKEN?: string;
  SCRAPE_ALLOWED_HOSTS?: string;
  /**
   * Dashboard login rate limiter (see [[ratelimits]] in wrangler.toml).
   * Optional so local dev / tests without the binding keep working;
   * when absent, logins are not rate limited.
   */
  LOGIN_RATE_LIMITER?: RateLimiter;
};
