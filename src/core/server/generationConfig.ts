import {
  AuthService,
  DEFAULT_PRODUCTION_GENERATION_POLICY,
  EntitlementService,
  GenerationPolicy,
  KeyMode,
  RateLimiter,
  UsageLedger
} from './generationContracts';

export interface ProductionAdapterBindings {
  auth?: AuthService;
  entitlement?: EntitlementService;
  rateLimiter?: RateLimiter;
  ledger?: UsageLedger;
}

export interface GenerationRuntimeConfig {
  nodeEnv: string | undefined;
  keyMode: KeyMode;
  requireAuth: boolean;
  requireOriginCheck: boolean;
  requireIdempotencyKey: boolean;
  allowedOrigins: readonly string[];
  policy: Readonly<GenerationPolicy>;
}

export interface PublicLaunchReadiness {
  ready: boolean;
  locked: boolean;
  missing: string[];
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0);
}

/**
 * Evaluates whether public production generation has every mandatory control
 * wired and configured. Fails closed whenever any dependency is missing.
 */
export function evaluatePublicLaunchReadiness(
  config: GenerationRuntimeConfig,
  adapters: ProductionAdapterBindings
): PublicLaunchReadiness {
  if (config.nodeEnv !== 'production') {
    return { ready: true, locked: false, missing: [] };
  }

  const missing: string[] = [];
  if (!adapters.auth) missing.push('auth');
  if (!adapters.entitlement) missing.push('entitlement');
  if (!adapters.rateLimiter && !adapters.ledger?.enforcesRateLimits) missing.push('rateLimiter');
  if (!adapters.ledger) missing.push('ledger');
  if (config.requireOriginCheck && config.allowedOrigins.length === 0) {
    missing.push('allowedOrigins');
  }
  if (config.keyMode !== 'byok-only') {
    missing.push('byokOnlyPolicy');
  }

  return {
    ready: missing.length === 0,
    locked: missing.length > 0,
    missing
  };
}

export function createProductionRuntimeConfig(options: {
  allowedOrigins: readonly string[];
  policy?: Partial<GenerationPolicy>;
  nodeEnv?: string;
}): GenerationRuntimeConfig {
  return {
    nodeEnv: options.nodeEnv ?? 'production',
    keyMode: 'byok-only',
    requireAuth: true,
    requireOriginCheck: true,
    requireIdempotencyKey: true,
    allowedOrigins: options.allowedOrigins,
    policy: {
      ...DEFAULT_PRODUCTION_GENERATION_POLICY,
      ...options.policy
    }
  };
}

export function createLocalDevRuntimeConfig(
  nodeEnv: string | undefined = process.env.NODE_ENV
): GenerationRuntimeConfig {
  return {
    nodeEnv,
    keyMode: 'local-dev',
    requireAuth: false,
    requireOriginCheck: false,
    requireIdempotencyKey: false,
    allowedOrigins: ['http://localhost:3000', 'http://127.0.0.1:3000'],
    policy: DEFAULT_PRODUCTION_GENERATION_POLICY
  };
}
