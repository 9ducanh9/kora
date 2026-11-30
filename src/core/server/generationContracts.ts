import type { KoraArchitectureModel } from '../ir/types';
import type { SemanticGenerationReview } from '../ai/semantics/requirements';
import type { ValidationIssue } from '../validation/issues';

export type KeyMode = 'byok-only' | 'local-dev';

export interface GenerationPolicy {
  maxRequestBytes: number;
  maxPromptLength: number;
  maxScopeLength: number;
  maxRequestsPerMinute: number;
  windowMs: number;
  maxConcurrentGenerations: number;
  monthlyIncludedUnits: number;
  globalDailyUnitCeiling: number;
  providerTimeoutMs: number;
  routeDeadlineMs: number;
}

export const DEFAULT_PRODUCTION_GENERATION_POLICY: Readonly<GenerationPolicy> = {
  maxRequestBytes: 64 * 1024,
  maxPromptLength: 20_000,
  maxScopeLength: 120,
  maxRequestsPerMinute: 5,
  windowMs: 60_000,
  maxConcurrentGenerations: 1,
  monthlyIncludedUnits: 200,
  globalDailyUnitCeiling: 5_000,
  providerTimeoutMs: 90_000,
  routeDeadlineMs: 55_000
};

export interface AuthenticatedUser {
  accountId: string;
  sessionId: string;
}

export type AuthResult =
  | { authenticated: true; user: AuthenticatedUser }
  | { authenticated: false; reason: 'missing' | 'expired' | 'revoked' | 'invalid' };

export interface AuthService {
  readonly name: string;
  authenticate(request: Request): Promise<AuthResult>;
}

export type EntitlementResult =
  | {
      allowed: true;
      planId: string;
      monthlyQuotaUnits: number;
    }
  | {
      allowed: false;
      reason: 'paused' | 'suspended' | 'quota_exhausted' | 'plan_required';
    };

export interface EntitlementService {
  readonly name: string;
  checkEntitlement(accountId: string, nowMs: number): Promise<EntitlementResult>;
}

export type RateLimitReservation =
  | { allowed: true; release: () => Promise<void> | void }
  | { allowed: false; reason: 'rate' | 'concurrency'; retryAfterSeconds: number };

export interface RateLimiter {
  readonly name: string;
  reserve(input: {
    accountId: string;
    nowMs: number;
    policy: Readonly<GenerationPolicy>;
  }): Promise<RateLimitReservation>;
}

export type LedgerStatus = 'RESERVED' | 'SETTLED' | 'RELEASED' | 'UNKNOWN';

export interface UsageMetrics {
  source: 'provider-reported' | 'unavailable';
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface SanitizedGenerationSuccess {
  success: true;
  model: KoraArchitectureModel;
  issues: ValidationIssue[];
  review?: SemanticGenerationReview;
  parser: {
    id: string;
    name: string;
    model: string;
  };
}

/**
 * Persisted usage record. By policy (Step 7 §7–§8), a ledger entry MUST NEVER
 * store prompts, diagrams, BYOK API keys, or raw provider response bodies.
 */
export interface UsageLedgerEntry {
  accountId: string;
  idempotencyKey: string;
  correlationId: string;
  provider: string;
  requestedModel: string;
  returnedModel?: string;
  status: LedgerStatus;
  unitsReserved: number;
  unitsSettled: number;
  usage: UsageMetrics;
  createdAtMs: number;
  updatedAtMs: number;
  /** Short-lived sanitized payload for idempotent replay (never persisted long-term with raw prompt/key). */
  replayPayload?: SanitizedGenerationSuccess;
}

export type LedgerReserveResult =
  | { kind: 'reserved'; entry: UsageLedgerEntry }
  | { kind: 'idempotent-replay'; entry: UsageLedgerEntry }
  | { kind: 'denied'; reason: 'quota_exhausted' | 'global_hard_stop' };

export interface UsageLedger {
  readonly name: string;
  reserveAtomic(input: {
    accountId: string;
    idempotencyKey: string;
    correlationId: string;
    provider: string;
    requestedModel: string;
    unitsToReserve: number;
    monthlyQuotaUnits: number;
    globalDailyUnitCeiling: number;
    nowMs: number;
  }): Promise<LedgerReserveResult>;

  settle(input: {
    accountId: string;
    idempotencyKey: string;
    returnedModel?: string;
    unitsSettled: number;
    usage: UsageMetrics;
    replayPayload?: SanitizedGenerationSuccess;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null>;

  release(input: {
    accountId: string;
    idempotencyKey: string;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null>;

  markUnknown(input: {
    accountId: string;
    idempotencyKey: string;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null>;

  getEntry(accountId: string, idempotencyKey: string): Promise<UsageLedgerEntry | null>;
}

/** Reserved for Milestone 4 if paid plans are enabled later. */
export interface BillingProvider {
  readonly name: string;
  verifyWebhookSignature(rawBody: string, signatureHeader: string | null): Promise<boolean>;
}

export interface SafeTelemetryEvent {
  correlationId: string;
  event:
    | 'generation.rejected'
    | 'generation.replayed'
    | 'generation.succeeded'
    | 'generation.failed'
    | 'generation.unknown';
  status: number;
  code: string;
  durationMs: number;
  provider?: string;
  model?: string;
  usageSource?: UsageMetrics['source'];
}
