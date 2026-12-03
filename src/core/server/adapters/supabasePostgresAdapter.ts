import {
  DEFAULT_PRODUCTION_GENERATION_POLICY,
  EntitlementResult,
  EntitlementService,
  GenerationPolicy,
  LedgerReserveResult,
  LedgerStatus,
  UsageLedger,
  UsageLedgerEntry,
  UsageMetrics
} from '../generationContracts';

const POSTGRES_TIMEOUT_MS = 8_000;

export interface SupabasePostgresConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  defaultMonthlyQuotaUnits?: number;
  fetcher?: typeof fetch;
}

interface RawLedgerRow {
  account_id: string;
  idempotency_key: string;
  correlation_id: string;
  provider: string;
  requested_model: string;
  returned_model?: string | null;
  status: LedgerStatus;
  units_reserved: number;
  units_settled: number;
  usage_source?: 'provider-reported' | 'unavailable';
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  created_at: string;
  updated_at: string;
}

function mapLedgerRow(row: RawLedgerRow): UsageLedgerEntry {
  const usage: UsageMetrics = row.usage_source === 'provider-reported'
    ? {
        source: 'provider-reported',
        ...(typeof row.prompt_tokens === 'number' ? { promptTokens: row.prompt_tokens } : {}),
        ...(typeof row.completion_tokens === 'number' ? { completionTokens: row.completion_tokens } : {}),
        ...(typeof row.total_tokens === 'number' ? { totalTokens: row.total_tokens } : {})
      }
    : { source: 'unavailable' };

  return {
    accountId: row.account_id,
    idempotencyKey: row.idempotency_key,
    correlationId: row.correlation_id,
    provider: row.provider,
    requestedModel: row.requested_model,
    ...(row.returned_model ? { returnedModel: row.returned_model } : {}),
    status: row.status,
    unitsReserved: row.units_reserved,
    unitsSettled: row.units_settled,
    usage,
    createdAtMs: Date.parse(row.created_at) || 0,
    updatedAtMs: Date.parse(row.updated_at) || 0
  };
}

async function fetchWithTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POSTGRES_TIMEOUT_MS);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export class SupabaseEntitlementAdapter implements EntitlementService {
  readonly name = 'supabase-postgres-entitlement';
  private readonly baseUrl: string;
  private readonly serviceRoleKey: string;
  private readonly defaultMonthlyQuotaUnits: number;
  private readonly fetcher: typeof fetch;

  constructor(config: SupabasePostgresConfig) {
    this.baseUrl = config.supabaseUrl.replace(/\/+$/, '');
    this.serviceRoleKey = config.serviceRoleKey;
    this.defaultMonthlyQuotaUnits =
      config.defaultMonthlyQuotaUnits ?? DEFAULT_PRODUCTION_GENERATION_POLICY.monthlyIncludedUnits;
    this.fetcher = config.fetcher ?? globalThis.fetch;
  }

  async checkEntitlement(accountId: string): Promise<EntitlementResult> {
    const query = `account_id=eq.${encodeURIComponent(accountId)}&select=plan_id,status,monthly_quota_units`;
    const response = await fetchWithTimeout(
      this.fetcher,
      `${this.baseUrl}/rest/v1/kora_entitlements?${query}`,
      {
        method: 'GET',
        headers: {
          apikey: this.serviceRoleKey,
          Authorization: `Bearer ${this.serviceRoleKey}`,
          Accept: 'application/json'
        }
      }
    );

    if (!response.ok) {
      // Fail closed if entitlement store is unreachable.
      return { allowed: false, reason: 'paused' };
    }

    const rows = (await response.json()) as Array<{
      plan_id?: string;
      status?: string;
      monthly_quota_units?: number;
    }>;
    const row = rows[0];
    if (!row) {
      return {
        allowed: true,
        planId: 'free-byok',
        monthlyQuotaUnits: this.defaultMonthlyQuotaUnits
      };
    }

    if (row.status === 'suspended') return { allowed: false, reason: 'suspended' };
    if (row.status === 'paused') return { allowed: false, reason: 'paused' };
    if (row.status !== 'active') return { allowed: false, reason: 'plan_required' };

    return {
      allowed: true,
      planId: row.plan_id ?? 'free-byok',
      monthlyQuotaUnits: typeof row.monthly_quota_units === 'number'
        ? row.monthly_quota_units
        : this.defaultMonthlyQuotaUnits
    };
  }
}

export class SupabaseUsageLedgerAdapter implements UsageLedger {
  readonly name = 'supabase-postgres-ledger';
  readonly enforcesRateLimits = true;
  private readonly baseUrl: string;
  private readonly serviceRoleKey: string;
  private readonly fetcher: typeof fetch;

  constructor(config: SupabasePostgresConfig) {
    this.baseUrl = config.supabaseUrl.replace(/\/+$/, '');
    this.serviceRoleKey = config.serviceRoleKey;
    this.fetcher = config.fetcher ?? globalThis.fetch;
  }

  private async rpc<T>(fnName: string, payload: Record<string, unknown>): Promise<T> {
    const response = await fetchWithTimeout(
      this.fetcher,
      `${this.baseUrl}/rest/v1/rpc/${fnName}`,
      {
        method: 'POST',
        headers: {
          apikey: this.serviceRoleKey,
          Authorization: `Bearer ${this.serviceRoleKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(payload)
      }
    );

    if (!response.ok) {
      throw new Error(`Ledger RPC ${fnName} failed with status ${response.status}.`);
    }
    return (await response.json()) as T;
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
    policy: Readonly<GenerationPolicy>;
    nowMs: number;
  }): Promise<LedgerReserveResult> {
    const result = await this.rpc<
      | { kind: 'reserved'; entry: RawLedgerRow }
      | { kind: 'idempotent-replay'; entry: RawLedgerRow }
      | { kind: 'denied'; reason: 'quota_exhausted' | 'global_hard_stop' }
      | { kind: 'denied'; reason: 'rate' | 'concurrency'; retry_after_seconds: number }
    >('kora_reserve_generation', {
      p_account_id: input.accountId,
      p_idempotency_key: input.idempotencyKey,
      p_correlation_id: input.correlationId,
      p_provider: input.provider,
      p_requested_model: input.requestedModel,
      p_units_to_reserve: input.unitsToReserve,
      p_monthly_quota_units: input.monthlyQuotaUnits,
      p_global_daily_ceiling: input.globalDailyUnitCeiling,
      p_max_requests: input.policy.maxRequestsPerMinute,
      p_window_seconds: Math.ceil(input.policy.windowMs / 1000),
      p_max_concurrent: input.policy.maxConcurrentGenerations,
      // Allow the route to finish recording its result before an abandoned slot expires.
      p_active_seconds: Math.ceil((input.policy.routeDeadlineMs + 15_000) / 1000)
    });

    if (result.kind === 'denied') {
      if ('retry_after_seconds' in result) {
        return { kind: 'denied', reason: result.reason, retryAfterSeconds: result.retry_after_seconds };
      }
      return result;
    }
    return {
      kind: result.kind,
      entry: mapLedgerRow(result.entry)
    };
  }

  async settle(input: {
    accountId: string;
    idempotencyKey: string;
    returnedModel?: string;
    unitsSettled: number;
    usage: UsageMetrics;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null> {
    const row = await this.rpc<RawLedgerRow | null>('kora_settle_generation', {
      p_account_id: input.accountId,
      p_idempotency_key: input.idempotencyKey,
      p_returned_model: input.returnedModel ?? null,
      p_units_settled: input.unitsSettled,
      p_usage_source: input.usage.source,
      p_prompt_tokens: input.usage.promptTokens ?? null,
      p_completion_tokens: input.usage.completionTokens ?? null,
      p_total_tokens: input.usage.totalTokens ?? null
    });
    return row ? mapLedgerRow(row) : null;
  }

  async release(input: {
    accountId: string;
    idempotencyKey: string;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null> {
    const row = await this.rpc<RawLedgerRow | null>('kora_release_generation', {
      p_account_id: input.accountId,
      p_idempotency_key: input.idempotencyKey
    });
    return row ? mapLedgerRow(row) : null;
  }

  async markUnknown(input: {
    accountId: string;
    idempotencyKey: string;
    nowMs: number;
  }): Promise<UsageLedgerEntry | null> {
    const row = await this.rpc<RawLedgerRow | null>('kora_mark_unknown_generation', {
      p_account_id: input.accountId,
      p_idempotency_key: input.idempotencyKey
    });
    return row ? mapLedgerRow(row) : null;
  }

  async getEntry(accountId: string, idempotencyKey: string): Promise<UsageLedgerEntry | null> {
    const query = `account_id=eq.${encodeURIComponent(accountId)}&idempotency_key=eq.${encodeURIComponent(idempotencyKey)}`;
    const response = await fetchWithTimeout(
      this.fetcher,
      `${this.baseUrl}/rest/v1/kora_usage_ledger?${query}`,
      {
        method: 'GET',
        headers: {
          apikey: this.serviceRoleKey,
          Authorization: `Bearer ${this.serviceRoleKey}`,
          Accept: 'application/json'
        }
      }
    );
    if (!response.ok) return null;
    const rows = (await response.json()) as RawLedgerRow[];
    return rows[0] ? mapLedgerRow(rows[0]) : null;
  }
}
