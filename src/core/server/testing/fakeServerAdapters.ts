import {
  AuthResult,
  AuthService,
  EntitlementResult,
  EntitlementService,
  GenerationPolicy,
  LedgerReserveResult,
  RateLimiter,
  RateLimitReservation,
  SafeTelemetryEvent,
  SanitizedGenerationSuccess,
  UsageLedger,
  UsageLedgerEntry,
  UsageMetrics
} from '../generationContracts';

export class FakeClock {
  private currentMs: number;
  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }
  now = (): number => this.currentMs;
  advance(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
}

export interface FakeSessionRecord {
  accountId: string;
  sessionId: string;
  expiresAtMs: number;
  revoked?: boolean;
}

export class FakeAuthService implements AuthService {
  readonly name = 'fake-auth';
  private sessions = new Map<string, FakeSessionRecord>();
  private clock: FakeClock;

  constructor(clock: FakeClock) {
    this.clock = clock;
  }

  registerSession(token: string, record: FakeSessionRecord): void {
    this.sessions.set(token, { ...record });
  }

  revokeSession(token: string): void {
    const existing = this.sessions.get(token);
    if (existing) existing.revoked = true;
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }

  async authenticate(request: Request): Promise<AuthResult> {
    const cookieHeader = request.headers.get('cookie') ?? '';
    const match = cookieHeader.match(/(?:^|;\s*)kora_session=([^;]+)/);
    const token = match?.[1]?.trim();
    if (!token) {
      return { authenticated: false, reason: 'missing' };
    }

    const session = this.sessions.get(token);
    if (!session) {
      return { authenticated: false, reason: 'invalid' };
    }
    if (session.revoked) {
      return { authenticated: false, reason: 'revoked' };
    }
    if (this.clock.now() >= session.expiresAtMs) {
      return { authenticated: false, reason: 'expired' };
    }
    return {
      authenticated: true,
      user: {
        accountId: session.accountId,
        sessionId: session.sessionId
      }
    };
  }
}

export class FakeEntitlementService implements EntitlementService {
  readonly name = 'fake-entitlement';
  private entitlements = new Map<string, EntitlementResult>();

  setEntitlement(accountId: string, result: EntitlementResult): void {
    this.entitlements.set(accountId, result);
  }

  async checkEntitlement(accountId: string): Promise<EntitlementResult> {
    return (
      this.entitlements.get(accountId) ?? {
        allowed: true,
        planId: 'free-byok',
        monthlyQuotaUnits: 200
      }
    );
  }
}

interface SharedRateBucket {
  windowStartedAt: number;
  requests: number;
  active: number;
}

/** Simulates an atomic shared store (like Upstash Redis) accessed by multiple serverless instances. */
export class FakeSharedRateLimiter implements RateLimiter {
  readonly name = 'fake-shared-rate-limiter';
  private buckets = new Map<string, SharedRateBucket>();

  async reserve(input: {
    accountId: string;
    nowMs: number;
    policy: Readonly<GenerationPolicy>;
  }): Promise<RateLimitReservation> {
    const { accountId, nowMs, policy } = input;
    let bucket = this.buckets.get(accountId);
    if (!bucket) {
      bucket = { windowStartedAt: nowMs, requests: 0, active: 0 };
      this.buckets.set(accountId, bucket);
    } else if (nowMs - bucket.windowStartedAt >= policy.windowMs || nowMs < bucket.windowStartedAt) {
      bucket.windowStartedAt = nowMs;
      bucket.requests = 0;
    }

    if (bucket.active >= policy.maxConcurrentGenerations) {
      return { allowed: false, reason: 'concurrency', retryAfterSeconds: 1 };
    }
    if (bucket.requests >= policy.maxRequestsPerMinute) {
      const remainingMs = Math.max(1, policy.windowMs - (nowMs - bucket.windowStartedAt));
      return {
        allowed: false,
        reason: 'rate',
        retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000))
      };
    }

    bucket.requests += 1;
    bucket.active += 1;
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        bucket!.active = Math.max(0, bucket!.active - 1);
      }
    };
  }
}

/** Simulates an atomic Postgres usage ledger with global hard-stop, account quota, and idempotency. */
export class FakeUsageLedger implements UsageLedger {
  readonly name = 'fake-usage-ledger';
  private entries = new Map<string, UsageLedgerEntry>();

  private key(accountId: string, idempotencyKey: string): string {
    return `${accountId}::${idempotencyKey}`;
  }

  private consumedUnitsForAccount(accountId: string): number {
    let total = 0;
    for (const entry of this.entries.values()) {
      if (entry.accountId !== accountId) continue;
      if (entry.status === 'RESERVED' || entry.status === 'UNKNOWN') total += entry.unitsReserved;
      else if (entry.status === 'SETTLED') total += entry.unitsSettled;
    }
    return total;
  }

  private consumedGlobalUnits(): number {
    let total = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === 'RESERVED' || entry.status === 'UNKNOWN') total += entry.unitsReserved;
      else if (entry.status === 'SETTLED') total += entry.unitsSettled;
    }
    return total;
  }

  async reserveAtomic(input: {
    accountId: string;
    idempotencyKey: string;
    correlationId: string;
    provider: string;
    requestedModel: string;
    unitsToReserve: number;
    monthlyQuotaUnits: number;
    globalDailyUnitCeiling: number;
    nowMs: number;
  }): Promise<LedgerReserveResult> {
    const composite = this.key(input.accountId, input.idempotencyKey);
    const existing = this.entries.get(composite);
    if (existing) {
      return { kind: 'idempotent-replay', entry: { ...existing } };
    }

    if (this.consumedGlobalUnits() + input.unitsToReserve > input.globalDailyUnitCeiling) {
      return { kind: 'denied', reason: 'global_hard_stop' };
    }
    if (this.consumedUnitsForAccount(input.accountId) + input.unitsToReserve > input.monthlyQuotaUnits) {
      return { kind: 'denied', reason: 'quota_exhausted' };
    }

    const entry: UsageLedgerEntry = {
      accountId: input.accountId,
      idempotencyKey: input.idempotencyKey,
      correlationId: input.correlationId,
      provider: input.provider,
      requestedModel: input.requestedModel,
      status: 'RESERVED',
      unitsReserved: input.unitsToReserve,
      unitsSettled: 0,
      usage: { source: 'unavailable' },
      createdAtMs: input.nowMs,
      updatedAtMs: input.nowMs
    };
    this.entries.set(composite, entry);
    return { kind: 'reserved', entry: { ...entry } };
  }

  async settle(input: {
    accountId: string;
    idempotencyKey: string;
    returnedModel?: string;
    unitsSettled: number;
    usage: UsageMetrics;
    replayPayload?: SanitizedGenerationSuccess;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null> {
    const entry = this.entries.get(this.key(input.accountId, input.idempotencyKey));
    if (!entry) return null;
    if (entry.status === 'SETTLED') return { ...entry };
    if (entry.status !== 'RESERVED') return { ...entry };
    entry.status = 'SETTLED';
    entry.returnedModel = input.returnedModel;
    entry.unitsSettled = input.unitsSettled;
    entry.usage = { ...input.usage };
    entry.replayPayload = input.replayPayload;
    entry.updatedAtMs = input.nowMs;
    return { ...entry };
  }

  async release(input: {
    accountId: string;
    idempotencyKey: string;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null> {
    const entry = this.entries.get(this.key(input.accountId, input.idempotencyKey));
    if (!entry) return null;
    if (entry.status === 'RELEASED') return { ...entry };
    if (entry.status !== 'RESERVED') return { ...entry };
    entry.status = 'RELEASED';
    entry.unitsSettled = 0;
    entry.updatedAtMs = input.nowMs;
    return { ...entry };
  }

  async markUnknown(input: {
    accountId: string;
    idempotencyKey: string;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null> {
    const entry = this.entries.get(this.key(input.accountId, input.idempotencyKey));
    if (!entry) return null;
    if (entry.status === 'UNKNOWN') return { ...entry };
    if (entry.status !== 'RESERVED') return { ...entry };
    entry.status = 'UNKNOWN';
    entry.updatedAtMs = input.nowMs;
    return { ...entry };
  }

  async getEntry(accountId: string, idempotencyKey: string): Promise<UsageLedgerEntry | null> {
    const entry = this.entries.get(this.key(accountId, idempotencyKey));
    return entry ? { ...entry } : null;
  }

  allEntries(): UsageLedgerEntry[] {
    return Array.from(this.entries.values()).map(entry => ({ ...entry }));
  }
}

export class TelemetrySpy {
  readonly events: SafeTelemetryEvent[] = [];
  record = (event: SafeTelemetryEvent): void => {
    this.events.push(event);
  };
}
