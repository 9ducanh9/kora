import { SupabaseAuthAdapter } from './adapters/supabaseAuthAdapter';
import {
  SupabaseEntitlementAdapter,
  SupabaseUsageLedgerAdapter
} from './adapters/supabasePostgresAdapter';
import { UpstashRateLimiterAdapter } from './adapters/upstashRateLimiterAdapter';
import {
  createLocalDevRuntimeConfig,
  createProductionRuntimeConfig,
  evaluatePublicLaunchReadiness,
  GenerationRuntimeConfig,
  parseAllowedOrigins,
  ProductionAdapterBindings,
  PublicLaunchReadiness
} from './generationConfig';
import { DEFAULT_PRODUCTION_GENERATION_POLICY, GenerationPolicy, RateLimiter } from './generationContracts';
import { reserveLocalGeneration } from './localGenerationLimiter';

const localDevRateLimiter: RateLimiter = {
  name: 'local-in-process-limiter',
  async reserve({ accountId, nowMs, policy }) {
    return reserveLocalGeneration(accountId, nowMs, {
      maxRequests: policy.maxRequestsPerMinute,
      windowMs: policy.windowMs,
      maxConcurrent: policy.maxConcurrentGenerations
    });
  }
};

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function readProductionPolicy(env: Record<string, string | undefined>): Partial<GenerationPolicy> {
  return {
    maxRequestsPerMinute: parsePositiveInt(
      env.KORA_MAX_REQUESTS_PER_MINUTE,
      DEFAULT_PRODUCTION_GENERATION_POLICY.maxRequestsPerMinute
    ),
    monthlyIncludedUnits: parsePositiveInt(
      env.KORA_MONTHLY_QUOTA_UNITS,
      DEFAULT_PRODUCTION_GENERATION_POLICY.monthlyIncludedUnits
    ),
    globalDailyUnitCeiling: parsePositiveInt(
      env.KORA_GLOBAL_DAILY_CEILING,
      DEFAULT_PRODUCTION_GENERATION_POLICY.globalDailyUnitCeiling
    )
  };
}

export interface ResolvedGenerationRuntime {
  config: GenerationRuntimeConfig;
  adapters: ProductionAdapterBindings;
  authAdapter?: SupabaseAuthAdapter;
  readiness: PublicLaunchReadiness;
}

/**
 * Resolves runtime configuration and server adapters from environment variables.
 * Fails closed in production unless every mandatory Supabase + Upstash + Origin
 * setting is present.
 */
export function resolveGenerationRuntime(
  env: Record<string, string | undefined> = process.env,
  fetcher?: typeof fetch
): ResolvedGenerationRuntime {
  if (env.NODE_ENV !== 'production') {
    const config = createLocalDevRuntimeConfig(env.NODE_ENV);
    const adapters: ProductionAdapterBindings = {
      rateLimiter: localDevRateLimiter
    };
    return {
      config,
      adapters,
      readiness: evaluatePublicLaunchReadiness(config, adapters)
    };
  }

  const supabaseUrl = env.SUPABASE_URL?.trim();
  const supabaseAnonKey = env.SUPABASE_ANON_KEY?.trim();
  const supabaseServiceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const upstashUrl = env.UPSTASH_REDIS_REST_URL?.trim();
  const upstashToken = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const allowedOrigins = parseAllowedOrigins(env.KORA_ALLOWED_ORIGINS);
  const policy = readProductionPolicy(env);

  const config = createProductionRuntimeConfig({
    allowedOrigins,
    policy,
    nodeEnv: env.NODE_ENV
  });

  const authAdapter = supabaseUrl && supabaseAnonKey
    ? new SupabaseAuthAdapter({ supabaseUrl, supabaseAnonKey, fetcher })
    : undefined;

  const entitlementAdapter = supabaseUrl && supabaseServiceRoleKey
    ? new SupabaseEntitlementAdapter({
        supabaseUrl,
        serviceRoleKey: supabaseServiceRoleKey,
        defaultMonthlyQuotaUnits: config.policy.monthlyIncludedUnits,
        fetcher
      })
    : undefined;

  const ledgerAdapter = supabaseUrl && supabaseServiceRoleKey
    ? new SupabaseUsageLedgerAdapter({
        supabaseUrl,
        serviceRoleKey: supabaseServiceRoleKey,
        fetcher
      })
    : undefined;

  const rateLimiterAdapter = upstashUrl && upstashToken
    ? new UpstashRateLimiterAdapter({
        restUrl: upstashUrl,
        restToken: upstashToken,
        fetcher
      })
    : undefined;

  const candidateAdapters: ProductionAdapterBindings = {
    ...(authAdapter ? { auth: authAdapter } : {}),
    ...(entitlementAdapter ? { entitlement: entitlementAdapter } : {}),
    ...(rateLimiterAdapter ? { rateLimiter: rateLimiterAdapter } : {}),
    ...(ledgerAdapter ? { ledger: ledgerAdapter } : {})
  };

  const readiness = evaluatePublicLaunchReadiness(config, candidateAdapters);
  if (readiness.locked) {
    // Enforce fail-closed behavior if any single production dependency is missing.
    return {
      config,
      adapters: {},
      readiness
    };
  }

  return {
    config,
    adapters: candidateAdapters,
    authAdapter,
    readiness
  };
}
