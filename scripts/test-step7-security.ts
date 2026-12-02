import assert from 'node:assert/strict';
import { VerifiedDeepSeekArchitectureParser } from '../src/core/ai/providers/verifiedDeepseek.parser';
import { ArchitectureParseError, ArchitectureParseResult } from '../src/core/ai/parser.interface';
import {
  createProductionRuntimeConfig,
  evaluatePublicLaunchReadiness
} from '../src/core/server/generationConfig';
import { handleParseArchitectureRequest } from '../src/core/server/generationOrchestrator';
import {
  FakeAuthService,
  FakeClock,
  FakeEntitlementService,
  FakeSharedRateLimiter,
  FakeUsageLedger,
  TelemetrySpy
} from '../src/core/server/testing/fakeServerAdapters';
import { KoraArchitectureModel } from '../src/core/ir/types';

const ALLOWED_ORIGIN = 'https://kora.aurel.id.vn';
const SECRET_BYOK_KEY = 'sk-byok-super-secret-do-not-leak-9999';
const SECRET_PROMPT = 'Confidential internal VPC topology with secret-token-12345';

const SAMPLE_MODEL: KoraArchitectureModel = {
  version: '1.0',
  nodes: [{ id: 'cf', label: 'CloudFront', kind: 'aws-service', assetId: 'aws.cloudfront' }],
  containers: [],
  connections: []
};

function makeHarness(policyOverrides: Record<string, number> = {}) {
  const clock = new FakeClock();
  const auth = new FakeAuthService(clock);
  const entitlement = new FakeEntitlementService();
  const rateLimiter = new FakeSharedRateLimiter();
  const ledger = new FakeUsageLedger();
  const telemetry = new TelemetrySpy();

  auth.registerSession('valid-token', {
    accountId: 'acct-1',
    sessionId: 'sess-1',
    expiresAtMs: clock.now() + 60_000
  });
  auth.registerSession('expired-token', {
    accountId: 'acct-1',
    sessionId: 'sess-expired',
    expiresAtMs: clock.now() - 1
  });
  auth.registerSession('revoked-token', {
    accountId: 'acct-1',
    sessionId: 'sess-revoked',
    expiresAtMs: clock.now() + 60_000,
    revoked: true
  });

  const config = createProductionRuntimeConfig({
    allowedOrigins: [ALLOWED_ORIGIN],
    policy: policyOverrides
  });

  let providerCalls = 0;
  let lastSeenApiKey: string | undefined;
  let parserBehavior: (signal?: AbortSignal) => Promise<ArchitectureParseResult> = async () => ({
    model: SAMPLE_MODEL,
    issues: [],
    observation: {
      requestedModel: 'deepseek-chat',
      returnedModel: 'deepseek-chat',
      durationMs: 42,
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
    }
  });

  const run = (request: Request) =>
    handleParseArchitectureRequest(request, {
      config,
      adapters: { auth, entitlement, rateLimiter, ledger },
      localEnvApiKey: () => 'sk-server-managed-key-must-never-be-used-in-byok',
      now: clock.now,
      logEvent: telemetry.record,
      createParser: ({ apiKey }) => {
        lastSeenApiKey = apiKey;
        return {
          id: 'deepseek-verified',
          name: 'DeepSeek Verified',
          getModelName: () => 'deepseek-chat',
          async parse(_prompt, _ctx, options) {
            options?.onRequestSent?.();
            providerCalls += 1;
            return parserBehavior(options?.signal);
          }
        };
      }
    });

  return {
    clock,
    auth,
    entitlement,
    rateLimiter,
    ledger,
    telemetry,
    config,
    run,
    getProviderCalls: () => providerCalls,
    getLastSeenApiKey: () => lastSeenApiKey,
    setParserBehavior: (fn: (signal?: AbortSignal) => Promise<ArchitectureParseResult>) => {
      parserBehavior = fn;
    }
  };
}

function makeRequest(options: {
  body?: unknown;
  rawBody?: string;
  origin?: string | null;
  fetchSite?: string;
  cookie?: string | null;
  idempotencyKey?: string | null;
  signal?: AbortSignal;
} = {}): Request {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.origin !== null) headers.set('origin', options.origin ?? ALLOWED_ORIGIN);
  if (options.fetchSite) headers.set('sec-fetch-site', options.fetchSite);
  if (options.cookie !== null) headers.set('cookie', options.cookie ?? 'kora_session=valid-token');
  if (options.idempotencyKey !== null) {
    headers.set('idempotency-key', options.idempotencyKey ?? 'idem-key-00000001');
  }
  const payload = options.rawBody ?? JSON.stringify(
    options.body ?? { prompt: SECRET_PROMPT, apiKey: SECRET_BYOK_KEY }
  );
  return new Request(`${ALLOWED_ORIGIN}/api/parse-architecture`, {
    method: 'POST',
    headers,
    body: payload,
    signal: options.signal
  });
}

async function runAll() {
  // S01: Missing, expired, and revoked session -> 401, 0 provider calls
  {
    const h = makeHarness();
    const noCookie = await h.run(makeRequest({ cookie: null }));
    assert.equal(noCookie.status, 401);
    assert.equal(noCookie.body.code, 'AUTH_REQUIRED');

    const expired = await h.run(makeRequest({ cookie: 'kora_session=expired-token' }));
    assert.equal(expired.status, 401);
    assert.equal(expired.body.code, 'SESSION_EXPIRED');

    const revoked = await h.run(makeRequest({ cookie: 'kora_session=revoked-token' }));
    assert.equal(revoked.status, 401);
    assert.equal(revoked.body.code, 'SESSION_REVOKED');

    assert.equal(h.getProviderCalls(), 0);
    assert.equal(h.ledger.allEntries().length, 0);
  }

  // S02: Origin / CSRF checks reject before quota reservation or provider call
  {
    const h = makeHarness();
    const missingOrigin = await h.run(makeRequest({ origin: null }));
    assert.equal(missingOrigin.status, 403);
    assert.equal(missingOrigin.body.code, 'INVALID_ORIGIN');

    const evilOrigin = await h.run(makeRequest({ origin: 'https://evil.example.com' }));
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.body.code, 'INVALID_ORIGIN');

    const crossSite = await h.run(makeRequest({ fetchSite: 'cross-site' }));
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.body.code, 'INVALID_ORIGIN');

    assert.equal(h.getProviderCalls(), 0);
    assert.equal(h.ledger.allEntries().length, 0);
  }

  // S03: Oversized body, unknown fields (plan/userId), bad prompt/scope, invalid idempotency key
  {
    const h = makeHarness({ maxRequestBytes: 256 });
    const tooLarge = await h.run(makeRequest({ rawBody: JSON.stringify({ prompt: 'a'.repeat(400), apiKey: SECRET_BYOK_KEY }) }));
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.code, 'REQUEST_TOO_LARGE');

    const tamperedPlan = await h.run(makeRequest({ body: { prompt: 'valid', apiKey: SECRET_BYOK_KEY, plan: 'enterprise', userId: 'admin' } }));
    assert.equal(tamperedPlan.status, 400);
    assert.equal(tamperedPlan.body.code, 'INVALID_REQUEST');

    const emptyPrompt = await h.run(makeRequest({ body: { prompt: '   ', apiKey: SECRET_BYOK_KEY } }));
    assert.equal(emptyPrompt.status, 400);

    const missingIdem = await h.run(makeRequest({ idempotencyKey: null }));
    assert.equal(missingIdem.status, 400);
    assert.equal(missingIdem.body.code, 'MISSING_IDEMPOTENCY_KEY');

    const invalidIdem = await h.run(makeRequest({ idempotencyKey: 'bad key!' }));
    assert.equal(invalidIdem.status, 400);
    assert.equal(invalidIdem.body.code, 'INVALID_IDEMPOTENCY_KEY');

    assert.equal(h.getProviderCalls(), 0);
    assert.equal(h.ledger.allEntries().length, 0);
  }

  // S04: Entitlement paused/suspended, account quota exhausted, and global hard-stop
  {
    const h = makeHarness({ globalDailyUnitCeiling: 1 });
    h.entitlement.setEntitlement('acct-1', { allowed: false, reason: 'paused' });
    const paused = await h.run(makeRequest({ idempotencyKey: 'idem-s04-paused' }));
    assert.equal(paused.status, 402);
    assert.equal(paused.body.code, 'ENTITLEMENT_PAUSED');

    h.entitlement.setEntitlement('acct-1', { allowed: false, reason: 'suspended' });
    const suspended = await h.run(makeRequest({ idempotencyKey: 'idem-s04-susp' }));
    assert.equal(suspended.status, 403);
    assert.equal(suspended.body.code, 'ACCOUNT_SUSPENDED');

    // Quota = 1, global ceiling = 1 -> first succeeds, second hits global hard-stop
    h.entitlement.setEntitlement('acct-1', { allowed: true, planId: 'free-byok', monthlyQuotaUnits: 5 });
    const first = await h.run(makeRequest({ idempotencyKey: 'idem-s04-first' }));
    assert.equal(first.status, 200);
    assert.equal(h.getProviderCalls(), 1);

    const hardStop = await h.run(makeRequest({ idempotencyKey: 'idem-s04-second' }));
    assert.equal(hardStop.status, 503);
    assert.equal(hardStop.body.code, 'GLOBAL_SPEND_LIMIT_REACHED');
    assert.equal(h.getProviderCalls(), 1);

    // Account quota exhausted
    const hQuota = makeHarness({ globalDailyUnitCeiling: 100 });
    hQuota.entitlement.setEntitlement('acct-1', { allowed: true, planId: 'free-byok', monthlyQuotaUnits: 1 });
    assert.equal((await hQuota.run(makeRequest({ idempotencyKey: 'idem-quota-01' }))).status, 200);
    const overQuota = await hQuota.run(makeRequest({ idempotencyKey: 'idem-quota-02' }));
    assert.equal(overQuota.status, 402);
    assert.equal(overQuota.body.code, 'QUOTA_EXHAUSTED');
    assert.equal(hQuota.getProviderCalls(), 1);
  }

  // S05: Multi-instance concurrency & rate limiting -> 429 + Retry-After, releases ledger
  {
    const h = makeHarness({ maxConcurrentGenerations: 1, maxRequestsPerMinute: 2 });
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    h.setParserBehavior(async () => {
      await gate;
      return {
        model: SAMPLE_MODEL,
        issues: [],
        observation: { requestedModel: 'deepseek-chat', returnedModel: 'deepseek-chat', durationMs: 10, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
      };
    });

    const inFlight = h.run(makeRequest({ idempotencyKey: 'idem-s05-0001' }));
    await Promise.resolve();
    const concurrentDenied = await h.run(makeRequest({ idempotencyKey: 'idem-s05-0002' }));
    assert.equal(concurrentDenied.status, 429);
    assert.equal(concurrentDenied.body.code, 'CONCURRENT_GENERATION_LIMIT');
    assert.ok(Number(concurrentDenied.headers['Retry-After']) >= 1);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s05-0002'))?.status, 'RELEASED');

    releaseFirst();
    assert.equal((await inFlight).status, 200);
    assert.equal(h.getProviderCalls(), 1);

    // Second request in same minute succeeds; third hits rate limit
    h.setParserBehavior(async () => ({ model: SAMPLE_MODEL, issues: [] }));
    assert.equal((await h.run(makeRequest({ idempotencyKey: 'idem-s05-0003' }))).status, 200);
    const rateDenied = await h.run(makeRequest({ idempotencyKey: 'idem-s05-0004' }));
    assert.equal(rateDenied.status, 429);
    assert.equal(rateDenied.body.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(Number(rateDenied.headers['Retry-After']) >= 1);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s05-0004'))?.status, 'RELEASED');
    assert.equal(h.getProviderCalls(), 2);
  }

  // S06: Parallel & repeated requests with same Idempotency-Key -> max 1 provider call
  {
    const h = makeHarness();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    h.setParserBehavior(async () => {
      await gate;
      return { model: SAMPLE_MODEL, issues: [] };
    });

    const firstPromise = h.run(makeRequest({ idempotencyKey: 'idem-s06-same' }));
    await Promise.resolve();
    const parallelSameKey = await h.run(makeRequest({ idempotencyKey: 'idem-s06-same' }));
    assert.equal(parallelSameKey.status, 409);
    assert.equal(parallelSameKey.body.code, 'GENERATION_IN_PROGRESS');

    finish();
    const firstResult = await firstPromise;
    assert.equal(firstResult.status, 200);

    const replay = await h.run(makeRequest({ idempotencyKey: 'idem-s06-same' }));
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, 'GENERATION_ALREADY_SETTLED');
    assert.equal(replay.body.model, undefined);
    assert.equal(replay.body.review, undefined);
    assert.deepEqual(firstResult.body.model, SAMPLE_MODEL);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s06-same'))?.unitsSettled, 1);
    assert.equal(h.getProviderCalls(), 1);
  }

  {
    const h = makeHarness();
    const normalReserve = h.rateLimiter.reserve.bind(h.rateLimiter);
    h.rateLimiter.reserve = async () => { throw new Error('simulated timeout'); };
    const denied = await h.run(makeRequest({ idempotencyKey: 'limiter-outage' }));
    assert.equal(denied.status, 503);
    assert.equal(denied.body.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.equal((await h.ledger.getEntry('acct-1', 'limiter-outage'))?.status, 'RELEASED');
    assert.equal(h.getProviderCalls(), 0);
    h.rateLimiter.reserve = normalReserve;
    h.entitlement.setEntitlement('acct-1', { allowed: true, planId: 'test', monthlyQuotaUnits: 1 });
    assert.equal((await h.run(makeRequest({ idempotencyKey: 'after-outage' }))).status, 200);
  }

  // Exercise the real multi-call parser with a local HTTP response stub.
  for (const status of [401, 403, 429]) {
    for (const afterExtraction of [false, true]) {
      const h = makeHarness();
      let calls = 0;
      const transport = async () => {
        calls++;
        if (afterExtraction && calls === 1) {
          const requirements = { entities: [{ id: 'cf', label: 'CloudFront', kind: 'node', provider: 'aws', role: 'other', evidence: 'CloudFront' }], flows: [], placements: [], exclusions: [], notes: [] };
          return Response.json({ choices: [{ message: { content: JSON.stringify(requirements) } }] });
        }
        return new Response(null, { status });
      };
      const id = 'upstream-' + status + '-' + afterExtraction;
      const result = await handleParseArchitectureRequest(makeRequest({ idempotencyKey: id, body: { prompt: 'CloudFront', apiKey: 'fixture' } }), {
        config: h.config, adapters: h, now: h.clock.now,
        createParser: () => new VerifiedDeepSeekArchitectureParser('fixture', 'test-model', transport)
      });
      assert.equal(result.status, status);
      assert.equal(calls, afterExtraction ? 2 : 1);
      const entry = await h.ledger.getEntry('acct-1', id);
      assert.equal(entry?.status, afterExtraction ? 'SETTLED' : 'RELEASED');
      assert.equal(entry?.unitsSettled, afterExtraction ? 1 : 0);
    }
  }

  // S07: Provider outcomes (success, 429, timeout, client abort, unexpected error)
  {
    const h = makeHarness({ maxRequestsPerMinute: 20 });

    // 429 from provider -> RELEASED
    h.setParserBehavior(async () => {
      throw new ArchitectureParseError('PROVIDER_RATE_LIMIT', 'Upstream rate limited.', [], 429);
    });
    const upstream429 = await h.run(makeRequest({ idempotencyKey: 'idem-s07-429' }));
    assert.equal(upstream429.status, 429);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s07-429'))?.status, 'RELEASED');

    // Timeout -> UNKNOWN
    h.setParserBehavior(async () => {
      throw new ArchitectureParseError('PROVIDER_TIMEOUT', 'Timed out.', [], 504);
    });
    const timeoutRes = await h.run(makeRequest({ idempotencyKey: 'idem-s07-timeout' }));
    assert.equal(timeoutRes.status, 504);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s07-timeout'))?.status, 'UNKNOWN');

    // Client abort -> 499 + UNKNOWN
    const ac = new AbortController();
    h.setParserBehavior(async signal => {
      ac.abort();
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return { model: SAMPLE_MODEL, issues: [] };
    });
    const aborted = await h.run(makeRequest({ idempotencyKey: 'idem-s07-abort', signal: ac.signal }));
    assert.equal(aborted.status, 499);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s07-abort'))?.status, 'UNKNOWN');

    // Unexpected provider error containing secrets -> sanitized 502 + UNKNOWN, no secret leak
    h.setParserBehavior(async () => {
      throw new Error(`Upstream failed with key=${SECRET_BYOK_KEY} and prompt=${SECRET_PROMPT}`);
    });
    const crashed = await h.run(makeRequest({ idempotencyKey: 'idem-s07-crash' }));
    assert.equal(crashed.status, 502);
    assert.equal((await h.ledger.getEntry('acct-1', 'idem-s07-crash'))?.status, 'UNKNOWN');
    assert.ok(!JSON.stringify(crashed.body).includes(SECRET_BYOK_KEY));
    assert.ok(!JSON.stringify(crashed.body).includes(SECRET_PROMPT));
  }

  // S08: BYOK-only policy & secret hygiene (no env fallback, no key/prompt in ledger or telemetry)
  {
    const h = makeHarness();
    const missingByok = await h.run(makeRequest({ body: { prompt: SECRET_PROMPT }, idempotencyKey: 'idem-s08-missing' }));
    assert.equal(missingByok.status, 400);
    assert.equal(missingByok.body.code, 'MISSING_BYOK_KEY');
    assert.equal(h.getProviderCalls(), 0);

    const ok = await h.run(makeRequest({ idempotencyKey: 'idem-s08-valid' }));
    assert.equal(ok.status, 200);
    assert.equal(h.getLastSeenApiKey(), SECRET_BYOK_KEY);

    const serializedLedger = JSON.stringify(h.ledger.allEntries());
    const serializedTelemetry = JSON.stringify(h.telemetry.events);
    const serializedResponse = JSON.stringify(ok.body);

    for (const blob of [serializedLedger, serializedTelemetry, serializedResponse]) {
      assert.ok(!blob.includes(SECRET_BYOK_KEY), 'BYOK key must never appear in ledger, telemetry, or response');
      assert.ok(!blob.includes(SECRET_PROMPT), 'Raw prompt must never appear in ledger, telemetry, or response');
    }
  }

  // S10: Logout immediately invalidates session
  {
    const h = makeHarness();
    assert.equal((await h.run(makeRequest({ idempotencyKey: 'idem-s10-before' }))).status, 200);
    h.auth.logout('valid-token');
    const afterLogout = await h.run(makeRequest({ idempotencyKey: 'idem-s10-after' }));
    assert.equal(afterLogout.status, 401);
    assert.equal(h.getProviderCalls(), 1);
  }

  // S11: Missing production dependencies fail closed (503, 0 provider calls)
  {
    const prodConfig = createProductionRuntimeConfig({ allowedOrigins: [ALLOWED_ORIGIN] });
    const partial = evaluatePublicLaunchReadiness(prodConfig, {});
    assert.equal(partial.ready, false);
    assert.equal(partial.locked, true);
    assert.deepEqual(partial.missing.sort(), ['auth', 'entitlement', 'ledger', 'rateLimiter']);

    let calls = 0;
    const blocked = await handleParseArchitectureRequest(makeRequest({ idempotencyKey: 'idem-s11-lock' }), {
      config: prodConfig,
      adapters: {},
      createParser: () => {
        calls += 1;
        return { id: 'noop', name: 'noop', async parse() { return { model: SAMPLE_MODEL, issues: [] }; } };
      }
    });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.body.code, 'PUBLIC_LAUNCH_NOT_CONFIGURED');
    assert.equal(calls, 0);
  }

  console.log('Step 7 security & integration suite passed (S01–S08, S10–S11).');
}

runAll().catch(error => {
  console.error('[FAIL] test-step7-security:', error);
  process.exit(1);
});
