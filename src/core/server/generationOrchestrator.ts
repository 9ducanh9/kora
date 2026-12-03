import crypto from 'node:crypto';
import { z } from 'zod';
import { ArchitectureContext, ArchitectureParseError, ArchitectureParseResult, ArchitectureParser, ParserRequestOptions } from '../ai/parser.interface';
import { readBoundedJsonBody } from './boundedJsonBody';
import { evaluatePublicLaunchReadiness, GenerationRuntimeConfig, ProductionAdapterBindings } from './generationConfig';
import { LedgerReserveResult, RateLimitReservation, SafeTelemetryEvent, UsageMetrics } from './generationContracts';
import { verifyRequestOrigin } from './originGuard';

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export interface GenerationParserFactoryInput {
  apiKey: string;
}

export interface GenerationOrchestratorDeps {
  config: GenerationRuntimeConfig;
  adapters: ProductionAdapterBindings;
  createParser: (input: GenerationParserFactoryInput) => Pick<ArchitectureParser, 'id' | 'name' | 'parse'> & {
    getModelName?: () => string;
  };
  localEnvApiKey?: () => string | undefined;
  now?: () => number;
  generateCorrelationId?: () => string;
  logEvent?: (event: SafeTelemetryEvent) => void;
}

export interface OrchestratorHttpResult {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function createRequestSchema(maxPromptLength: number, maxScopeLength: number) {
  return z.object({
    prompt: z
      .string()
      .max(maxPromptLength)
      .refine(value => value.trim().length > 0, 'Prompt cannot be empty.'),
    scope: z.string().max(maxScopeLength).optional(),
    apiKey: z.string().max(512).optional()
  }).strict();
}

function extractUsage(result: ArchitectureParseResult): UsageMetrics {
  const usage = result.observation?.usage;
  if (!usage || (usage.promptTokens === undefined && usage.completionTokens === undefined && usage.totalTokens === undefined)) {
    return { source: 'unavailable' };
  }
  return {
    source: 'provider-reported',
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens
  };
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return false;
}

/**
 * Coordinates the full Step 7 security & accounting pipeline for POST /api/parse-architecture:
 * fail-closed readiness -> Origin/CSRF -> bounded body & strict schema -> authentication ->
 * BYOK key validation -> idempotency key -> entitlement -> atomic ledger reservation ->
 * distributed rate/concurrency limit -> bounded provider call -> idempotent settlement/release/unknown.
 */
export async function handleParseArchitectureRequest(
  request: Request,
  deps: GenerationOrchestratorDeps
): Promise<OrchestratorHttpResult> {
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();
  const correlationId = deps.generateCorrelationId?.() ?? crypto.randomUUID();
  const baseHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Correlation-Id': correlationId
  };

  const emit = (
    event: SafeTelemetryEvent['event'],
    status: number,
    code: string,
    extra: Partial<Pick<SafeTelemetryEvent, 'provider' | 'model' | 'usageSource'>> = {}
  ) => {
    deps.logEvent?.({
      correlationId,
      event,
      status,
      code,
      durationMs: Math.max(0, now() - startedAt),
      ...extra
    });
  };

  const reject = (
    status: number,
    code: string,
    error: string,
    extraHeaders: Record<string, string> = {},
    extraBody: Record<string, unknown> = {}
  ): OrchestratorHttpResult => {
    emit('generation.rejected', status, code);
    return {
      status,
      headers: { ...baseHeaders, ...extraHeaders },
      body: { success: false, code, error, ...extraBody }
    };
  };

  const rejectRateLimit = (reason: 'rate' | 'concurrency', retryAfterSeconds: number) => reject(
    429,
    reason === 'concurrency' ? 'CONCURRENT_GENERATION_LIMIT' : 'RATE_LIMIT_EXCEEDED',
    reason === 'concurrency'
      ? 'Another generation is already running for this account.'
      : 'Rate limit exceeded. Please wait before trying again.',
    { 'Retry-After': String(Math.max(1, retryAfterSeconds)) }
  );

  // 1. Fail-closed production gate
  const readiness = evaluatePublicLaunchReadiness(deps.config, deps.adapters);
  if (readiness.locked) {
    return reject(
      503,
      'PUBLIC_LAUNCH_NOT_CONFIGURED',
      'Architecture generation is not enabled for this deployment.'
    );
  }

  // 2. Origin / CSRF check before body parsing or quota reservation
  if (deps.config.requireOriginCheck) {
    const originCheck = verifyRequestOrigin(request, deps.config.allowedOrigins);
    if (!originCheck.ok) {
      return reject(403, 'INVALID_ORIGIN', 'Request origin is not allowed.');
    }
  }

  // 3. Authentication check before consuming quota or calling provider
  let accountId = 'local-development';
  if (deps.config.requireAuth) {
    if (!deps.adapters.auth) {
      return reject(503, 'PUBLIC_LAUNCH_NOT_CONFIGURED', 'Authentication service is not configured.');
    }
    const authResult = await deps.adapters.auth.authenticate(request);
    if (!authResult.authenticated) {
      const code = authResult.reason === 'expired'
        ? 'SESSION_EXPIRED'
        : authResult.reason === 'revoked'
          ? 'SESSION_REVOKED'
          : 'AUTH_REQUIRED';
      return reject(401, code, 'Authentication is required to generate an architecture.');
    }
    accountId = authResult.user.accountId;
  }

  // 4. Bounded body read & strict schema validation (rejects unknown fields like plan/userId/role)
  const boundedBody = await readBoundedJsonBody(request, deps.config.policy.maxRequestBytes);
  if (!boundedBody.ok) {
    if (boundedBody.reason === 'too-large') {
      return reject(413, 'REQUEST_TOO_LARGE', 'Request body exceeds the maximum allowed size.');
    }
    return reject(400, 'INVALID_JSON', 'Request body must be valid UTF-8 JSON.');
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(boundedBody.text);
  } catch {
    return reject(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const schema = createRequestSchema(
    deps.config.policy.maxPromptLength,
    deps.config.policy.maxScopeLength
  );
  const parsedRequest = schema.safeParse(rawBody);
  if (!parsedRequest.success) {
    return reject(
      400,
      'INVALID_REQUEST',
      'Request must contain a non-empty prompt and only supported fields.'
    );
  }

  // 5. Idempotency key validation
  const headerIdempotencyKey = request.headers.get('idempotency-key')?.trim();
  if (deps.config.requireIdempotencyKey && !headerIdempotencyKey) {
    return reject(
      400,
      'MISSING_IDEMPOTENCY_KEY',
      'An Idempotency-Key header is required for architecture generation.'
    );
  }
  if (headerIdempotencyKey && !IDEMPOTENCY_KEY_PATTERN.test(headerIdempotencyKey)) {
    return reject(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key header must be 8–128 URL-safe ASCII characters.'
    );
  }
  const idempotencyKey = headerIdempotencyKey ?? correlationId;

  // 6. API key resolution — BYOK-only in production has NO fallback to server env key
  const requestApiKey = parsedRequest.data.apiKey?.trim();
  let effectiveApiKey: string | undefined;
  if (deps.config.keyMode === 'byok-only') {
    effectiveApiKey = requestApiKey || undefined;
    if (!effectiveApiKey) {
      return reject(
        400,
        'MISSING_BYOK_KEY',
        'Vui lòng nhập DeepSeek API Key của bạn để tạo sơ đồ.'
      );
    }
  } else {
    effectiveApiKey = requestApiKey || deps.localEnvApiKey?.();
    if (!effectiveApiKey) {
      return reject(
        401,
        'MISSING_PROVIDER_KEY',
        'Thiếu DeepSeek API Key. Vui lòng nhập key trong phần cài đặt.'
      );
    }
  }

  // 7. Entitlement check (server-owned; ignores any client-supplied plan/role)
  let monthlyQuotaUnits = deps.config.policy.monthlyIncludedUnits;
  if (deps.adapters.entitlement) {
    const entitlement = await deps.adapters.entitlement.checkEntitlement(accountId, now());
    if (!entitlement.allowed) {
      if (entitlement.reason === 'suspended') {
        return reject(403, 'ACCOUNT_SUSPENDED', 'This account is currently suspended.');
      }
      const code = entitlement.reason === 'paused'
        ? 'ENTITLEMENT_PAUSED'
        : entitlement.reason === 'quota_exhausted'
          ? 'QUOTA_EXHAUSTED'
          : 'PLAN_REQUIRED';
      return reject(402, code, 'Your account is not entitled to run architecture generation.');
    }
    monthlyQuotaUnits = entitlement.monthlyQuotaUnits;
  }

  // 8. Atomic usage ledger reservation + idempotency + global spend hard-stop
  const ledger = deps.adapters.ledger;
  if (ledger) {
    let ledgerResult: LedgerReserveResult;
    try {
      ledgerResult = await ledger.reserveAtomic({
        accountId,
        idempotencyKey,
        correlationId,
        provider: 'deepseek',
        requestedModel: 'deepseek-chat',
        unitsToReserve: 1,
        monthlyQuotaUnits,
        globalDailyUnitCeiling: deps.config.policy.globalDailyUnitCeiling,
        policy: deps.config.policy,
        nowMs: now()
      });
    } catch {
      return reject(503, 'GENERATION_LEDGER_UNAVAILABLE', 'Generation is temporarily unavailable. Please try again later.');
    }

    if (ledgerResult.kind === 'idempotent-replay') {
      const existing = ledgerResult.entry;
      if (existing.status === 'SETTLED') {
        return reject(409, 'GENERATION_ALREADY_SETTLED',
          'Quota was already recorded for this request. Its diagram is not stored on the server.');
      }
      if (existing.status === 'RESERVED') {
        return reject(
          409,
          'GENERATION_IN_PROGRESS',
          'A generation request with this Idempotency-Key is already in progress.'
        );
      }
      if (existing.status === 'UNKNOWN') {
        return reject(
          409,
          'GENERATION_STATE_UNKNOWN',
          'The previous attempt with this Idempotency-Key ended in an uncertain state. Use a new request to retry.'
        );
      }
      return reject(
        409,
        'IDEMPOTENCY_KEY_RELEASED',
        'This Idempotency-Key was already used for a failed attempt. Start a new attempt with a fresh key.'
      );
    }

    if (ledgerResult.kind === 'denied') {
      if ('retryAfterSeconds' in ledgerResult) {
        return rejectRateLimit(ledgerResult.reason, ledgerResult.retryAfterSeconds);
      }
      if (ledgerResult.reason === 'global_hard_stop') {
        return reject(
          503,
          'GLOBAL_SPEND_LIMIT_REACHED',
          'Architecture generation is temporarily paused due to service capacity limits.'
        );
      }
      return reject(
        402,
        'QUOTA_EXHAUSTED',
        'Monthly generation quota reached for this account.'
      );
    }
  }

  // 9. Standalone rate limiter for runtimes without the combined PostgreSQL reservation
  const ledgerKey = { accountId, idempotencyKey };
  const releaseUnusedQuota = () => ledger?.release({ ...ledgerKey, nowMs: now() });
  let rateReservation: RateLimitReservation | undefined;
  try {
    rateReservation = await deps.adapters.rateLimiter?.reserve({ accountId, nowMs: now(), policy: deps.config.policy });
  } catch {
    await releaseUnusedQuota();
    return reject(503, 'RATE_LIMITER_UNAVAILABLE', 'Generation is temporarily unavailable. Please try again later.');
  }

  if (rateReservation && !rateReservation.allowed) {
    await releaseUnusedQuota();
    return rejectRateLimit(rateReservation.reason, rateReservation.retryAfterSeconds);
  }

  // 10. Bounded provider execution (never logs API key, prompt, or raw provider body)
  const effectiveTimeoutMs = Math.min(
    deps.config.policy.providerTimeoutMs,
    deps.config.policy.routeDeadlineMs
  );
  let parserModel = 'deepseek-chat';
  let requestSent = false;
  let lastResponseStatus: number | undefined;
  let providerDidWork = false;
  const context: ArchitectureContext = { scope: parsedRequest.data.scope };
  const parseOptions: ParserRequestOptions = {
    signal: request.signal,
    timeoutMs: effectiveTimeoutMs,
    onRequestSent() {
      requestSent = true;
      lastResponseStatus = undefined;
    },
    onObservation({ httpStatus }) {
      lastResponseStatus = httpStatus;
      if (httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300) providerDidWork = true;
    }
  };

  try {
    let parsed: ArchitectureParseResult;
    let parser: ReturnType<GenerationOrchestratorDeps['createParser']>;
    try {
      request.signal.throwIfAborted();
      parser = deps.createParser({ apiKey: effectiveApiKey });
      parserModel = parser.getModelName?.() ?? parserModel;
      parsed = await parser.parse(parsedRequest.data.prompt, context, parseOptions);
    } catch (error: unknown) {
      const aborted = isAbortError(error) || request.signal.aborted;
      const failure = error instanceof ArchitectureParseError ? error : undefined;
      const status = aborted ? 499 : failure?.status ?? 502;
      const code = aborted ? 'CLIENT_ABORTED' : failure?.code ?? 'PROVIDER_REQUEST_FAILED';
      const message = aborted ? 'Generation request was cancelled before completion.'
        : failure?.publicMessage ?? 'Không thể hoàn tất yêu cầu phân tích kiến trúc.';
      const refused = status === 401 || status === 403 || status === 429;
      const unused = !requestSent || (refused && !providerDidWork);
      // One generation can make several upstream calls. A later refusal does not undo earlier work.
      const completed = providerDidWork &&
        (refused || (lastResponseStatus !== undefined && lastResponseStatus >= 200 && lastResponseStatus < 300));
      let event: SafeTelemetryEvent['event'] = 'generation.failed';
      if (unused) {
        await releaseUnusedQuota();
      } else if (completed || (!aborted && !refused && status < 500)) {
        await ledger?.settle({ ...ledgerKey, returnedModel: parserModel, unitsSettled: 1, usage: { source: 'unavailable' }, nowMs: now() });
      } else {
        await ledger?.markUnknown({ ...ledgerKey, nowMs: now() });
        event = 'generation.unknown';
      }

      emit(event, status, code, { provider: 'deepseek', model: parserModel });
      return { status, headers: baseHeaders, body: { success: false, code, error: message, issues: failure?.issues } };
    }

    const usage = extractUsage(parsed);
    const returnedModel = parsed.observation?.returnedModel ?? parsed.observation?.requestedModel ?? parserModel;
    await ledger?.settle({ ...ledgerKey, returnedModel, unitsSettled: 1, usage, nowMs: now() });
    emit('generation.succeeded', 200, 'OK', { provider: 'deepseek', model: returnedModel, usageSource: usage.source });
    return {
      status: 200,
      headers: baseHeaders,
      body: {
        success: true,
        model: parsed.model,
        issues: parsed.issues,
        review: parsed.review,
        parser: { id: parser.id, name: parser.name, model: returnedModel }
      }
    };
  } finally {
    await rateReservation?.release();
  }
}
