import { GenerationPolicy, RateLimiter, RateLimitReservation } from '../generationContracts';

const REDIS_TIMEOUT_MS = 5_000;

export interface UpstashRateLimiterConfig {
  restUrl: string;
  restToken: string;
  keyPrefix?: string;
  fetcher?: typeof fetch;
}

/**
 * Atomic Lua script: checks concurrency + fixed-window rate limit in one Redis round-trip.
 * Returns:
 *   {1, nextConc, nextReqs} -> allowed (incremented both keys with safe TTLs)
 *   {0, 1, 1}               -> denied due to concurrency
 *   {0, 2, retryAfterSec}   -> denied due to rate limit
 */
const RESERVE_LUA = `
local concKey = KEYS[1]
local rateKey = KEYS[2]
local maxConc = tonumber(ARGV[1])
local maxRate = tonumber(ARGV[2])
local concTtlSec = tonumber(ARGV[3])
local windowSec = tonumber(ARGV[4])

local active = tonumber(redis.call('GET', concKey) or '0')
if active >= maxConc then
  return {0, 1, 1}
end

local reqs = tonumber(redis.call('GET', rateKey) or '0')
if reqs >= maxRate then
  local ttl = redis.call('TTL', rateKey)
  if ttl < 1 then ttl = windowSec end
  return {0, 2, ttl}
end

local nextReqs = redis.call('INCR', rateKey)
if nextReqs == 1 then
  redis.call('EXPIRE', rateKey, windowSec)
end

local nextConc = redis.call('INCR', concKey)
redis.call('EXPIRE', concKey, concTtlSec)
return {1, nextConc, nextReqs}
`;

const RELEASE_LUA = `
local concKey = KEYS[1]
local active = tonumber(redis.call('GET', concKey) or '0')
if active <= 1 then
  redis.call('DEL', concKey)
  return 0
end
return redis.call('DECR', concKey)
`;

/**
 * Distributed atomic rate and concurrency limiter backed by Upstash Redis REST API.
 * Uses Lua scripts so concurrent serverless instances cannot oversubscribe.
 */
export class UpstashRateLimiterAdapter implements RateLimiter {
  readonly name = 'upstash-redis-limiter';
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly keyPrefix: string;
  private readonly fetcher: typeof fetch;

  constructor(config: UpstashRateLimiterConfig) {
    this.baseUrl = config.restUrl.replace(/\/+$/, '');
    this.token = config.restToken;
    this.keyPrefix = config.keyPrefix ?? 'kora:gen';
    this.fetcher = config.fetcher ?? globalThis.fetch;
  }

  private async evalLua(script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);
    try {
      const response = await this.fetcher(this.baseUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(['EVAL', script, keys.length, ...keys, ...args.map(String)]),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Upstash Redis EVAL failed with status ${response.status}.`);
      }

      const data = (await response.json()) as { result?: unknown; error?: string };
      if (data.error) {
        throw new Error(`Upstash Redis EVAL error: ${data.error}`);
      }
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async reserve(input: {
    accountId: string;
    nowMs: number;
    policy: Readonly<GenerationPolicy>;
  }): Promise<RateLimitReservation> {
    const concKey = `${this.keyPrefix}:conc:${input.accountId}`;
    const rateKey = `${this.keyPrefix}:rate:${input.accountId}`;
    const windowSec = Math.max(1, Math.ceil(input.policy.windowMs / 1000));
    const concTtlSec = Math.max(15, Math.ceil((input.policy.routeDeadlineMs + 15_000) / 1000));

    const result = (await this.evalLua(
      RESERVE_LUA,
      [concKey, rateKey],
      [
        input.policy.maxConcurrentGenerations,
        input.policy.maxRequestsPerMinute,
        concTtlSec,
        windowSec
      ]
    )) as number[];

    if (!Array.isArray(result) || result[0] !== 1) {
      const reason = result?.[1] === 1 ? 'concurrency' : 'rate';
      const retryAfterSeconds = Math.max(1, Number(result?.[2] ?? 1));
      return { allowed: false, reason, retryAfterSeconds };
    }

    let released = false;
    return {
      allowed: true,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await this.evalLua(RELEASE_LUA, [concKey], []);
        } catch {
          // Concurrency key carries a bounded TTL fallback so crashes cannot deadlock an account.
        }
      }
    };
  }
}
