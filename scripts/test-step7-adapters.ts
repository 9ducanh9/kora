import assert from 'node:assert/strict';
import { KoraArchitectureModel } from '../src/core/ir/types';
import { DEFAULT_PRODUCTION_GENERATION_POLICY } from '../src/core/server/generationContracts';
import { handleParseArchitectureRequest } from '../src/core/server/generationOrchestrator';
import { resolveGenerationRuntime } from '../src/core/server/productionRuntime';
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  KORA_SESSION_COOKIE_NAME,
  SupabaseAuthAdapter
} from '../src/core/server/adapters/supabaseAuthAdapter';
import {
  SupabaseEntitlementAdapter,
  SupabaseUsageLedgerAdapter
} from '../src/core/server/adapters/supabasePostgresAdapter';
import { UpstashRateLimiterAdapter } from '../src/core/server/adapters/upstashRateLimiterAdapter';

const FULL_PROD_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key-test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
  UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'upstash-token-test',
  KORA_ALLOWED_ORIGINS: 'https://kora.aurel.id.vn'
};

const SAMPLE_MODEL: KoraArchitectureModel = {
  version: '1.0',
  nodes: [{ id: 'cf', label: 'CloudFront', kind: 'aws-service', assetId: 'aws.cloudfront' }],
  containers: [],
  connections: []
};

async function testRuntimeFactoryFailClosed() {
  const emptyProd = resolveGenerationRuntime({ NODE_ENV: 'production' });
  assert.equal(emptyProd.readiness.ready, false);
  assert.equal(emptyProd.readiness.locked, true);
  assert.deepEqual(emptyProd.adapters, {});

  for (const requiredKey of [
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'KORA_ALLOWED_ORIGINS'
  ]) {
    const partialEnv = { ...FULL_PROD_ENV };
    delete partialEnv[requiredKey];
    const resolved = resolveGenerationRuntime(partialEnv);
    assert.equal(resolved.readiness.ready, false, `Missing ${requiredKey} must fail closed`);
    assert.equal(resolved.readiness.locked, true);
    assert.deepEqual(resolved.adapters, {});
  }

  const fullProd = resolveGenerationRuntime(FULL_PROD_ENV);
  assert.equal(fullProd.readiness.ready, true);
  assert.equal(fullProd.readiness.locked, false);
  assert.ok(fullProd.adapters.auth);
  assert.ok(fullProd.adapters.entitlement);
  assert.ok(fullProd.adapters.rateLimiter);
  assert.ok(fullProd.adapters.ledger);
  assert.ok(fullProd.authAdapter);
}

async function testSupabaseAuthAdapter() {
  const cookieHeader = buildSessionCookieHeader('tok-123', { secure: true, maxAgeSeconds: 3600 });
  assert.ok(cookieHeader.includes(`${KORA_SESSION_COOKIE_NAME}=tok-123`));
  assert.ok(cookieHeader.includes('HttpOnly'));
  assert.ok(cookieHeader.includes('SameSite=Lax'));
  assert.ok(cookieHeader.includes('Secure'));

  const clearHeader = buildClearSessionCookieHeader({ secure: true });
  assert.ok(clearHeader.includes('Max-Age=0'));

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const authz = new Headers(init?.headers).get('authorization');
    if (url.endsWith('/auth/v1/user')) {
      if (authz === 'Bearer valid-jwt') {
        return new Response(JSON.stringify({ id: '11111111-1111-1111-1111-111111111111' }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'invalid token' }), { status: 401 });
    }
    if (url.includes('/auth/v1/token')) {
      const body = JSON.parse(String(init?.body)) as { email: string; password: string };
      if (body.email === 'user@kora.test' && body.password === 'correct-pass') {
        return new Response(
          JSON.stringify({
            access_token: 'new-jwt-token',
            expires_in: 3600,
            user: { id: '11111111-1111-1111-1111-111111111111' }
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }
    return new Response(null, { status: 204 });
  };

  const auth = new SupabaseAuthAdapter({
    supabaseUrl: FULL_PROD_ENV.SUPABASE_URL,
    supabaseAnonKey: FULL_PROD_ENV.SUPABASE_ANON_KEY,
    fetcher: mockFetch
  });

  assert.deepEqual(
    await auth.authenticate(new Request('https://kora.aurel.id.vn')),
    { authenticated: false, reason: 'missing' }
  );

  const expired = await auth.authenticate(
    new Request('https://kora.aurel.id.vn', {
      headers: { cookie: `${KORA_SESSION_COOKIE_NAME}=expired-jwt` }
    })
  );
  assert.deepEqual(expired, { authenticated: false, reason: 'expired' });

  const valid = await auth.authenticate(
    new Request('https://kora.aurel.id.vn', {
      headers: { cookie: `${KORA_SESSION_COOKIE_NAME}=valid-jwt` }
    })
  );
  assert.equal(valid.authenticated, true);
  if (valid.authenticated) {
    assert.equal(valid.user.accountId, '11111111-1111-1111-1111-111111111111');
    assert.ok(valid.user.sessionId.startsWith('sb_'));
    assert.ok(!valid.user.sessionId.includes('valid-jwt'));
  }

  const badLogin = await auth.signInWithPassword('user@kora.test', 'wrong');
  assert.equal(badLogin.ok, false);
  const goodLogin = await auth.signInWithPassword('user@kora.test', 'correct-pass');
  assert.equal(goodLogin.ok, true);
}

async function testSupabasePostgresAdapters() {
  let entitlementStatus: 'active' | 'paused' | 'suspended' | 'missing' | 'error' = 'active';
  const recordedPayloads: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.body) recordedPayloads.push(String(init.body));

    if (url.includes('/rest/v1/kora_entitlements')) {
      if (entitlementStatus === 'error') return new Response('err', { status: 500 });
      if (entitlementStatus === 'missing') return new Response(JSON.stringify([]), { status: 200 });
      return new Response(
        JSON.stringify([{ plan_id: 'free-byok', status: entitlementStatus, monthly_quota_units: 120 }]),
        { status: 200 }
      );
    }

    if (url.endsWith('/rest/v1/rpc/kora_reserve_generation')) {
      return new Response(
        JSON.stringify({
          kind: 'reserved',
          entry: {
            account_id: '11111111-1111-1111-1111-111111111111',
            idempotency_key: 'idem-000001',
            correlation_id: 'corr-1',
            provider: 'deepseek',
            requested_model: 'deepseek-chat',
            status: 'RESERVED',
            units_reserved: 1,
            units_settled: 0,
            usage_source: 'unavailable',
            created_at: '2026-11-26T00:00:00Z',
            updated_at: '2026-11-26T00:00:00Z'
          }
        }),
        { status: 200 }
      );
    }

    if (url.endsWith('/rest/v1/rpc/kora_settle_generation')) {
      assert.deepEqual(Object.keys(JSON.parse(String(init?.body))).sort(), [
        'p_account_id', 'p_completion_tokens', 'p_idempotency_key', 'p_prompt_tokens',
        'p_returned_model', 'p_total_tokens', 'p_units_settled', 'p_usage_source'
      ]);
      return new Response(
        JSON.stringify({
          account_id: '11111111-1111-1111-1111-111111111111',
          idempotency_key: 'idem-000001',
          correlation_id: 'corr-1',
          provider: 'deepseek',
          requested_model: 'deepseek-chat',
          returned_model: 'deepseek-chat',
          status: 'SETTLED',
          units_reserved: 1,
          units_settled: 1,
          usage_source: 'provider-reported',
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
          created_at: '2026-11-26T00:00:00Z',
          updated_at: '2026-11-26T00:00:01Z'
        }),
        { status: 200 }
      );
    }

    if (url.endsWith('/rest/v1/rpc/kora_release_generation')) {
      return new Response(
        JSON.stringify({
          account_id: '11111111-1111-1111-1111-111111111111',
          idempotency_key: 'idem-000001',
          correlation_id: 'corr-1',
          provider: 'deepseek',
          requested_model: 'deepseek-chat',
          status: 'RELEASED',
          units_reserved: 1,
          units_settled: 0,
          usage_source: 'unavailable',
          created_at: '2026-11-26T00:00:00Z',
          updated_at: '2026-11-26T00:00:01Z'
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify([]), { status: 200 });
  };

  const ent = new SupabaseEntitlementAdapter({
    supabaseUrl: FULL_PROD_ENV.SUPABASE_URL,
    serviceRoleKey: FULL_PROD_ENV.SUPABASE_SERVICE_ROLE_KEY,
    fetcher: mockFetch
  });

  assert.deepEqual(await ent.checkEntitlement('acct-1'), {
    allowed: true,
    planId: 'free-byok',
    monthlyQuotaUnits: 120
  });
  entitlementStatus = 'paused';
  assert.deepEqual(await ent.checkEntitlement('acct-1'), { allowed: false, reason: 'paused' });
  entitlementStatus = 'suspended';
  assert.deepEqual(await ent.checkEntitlement('acct-1'), { allowed: false, reason: 'suspended' });
  entitlementStatus = 'error';
  assert.deepEqual(await ent.checkEntitlement('acct-1'), { allowed: false, reason: 'paused' });
  entitlementStatus = 'missing';
  assert.deepEqual(await ent.checkEntitlement('acct-1'), {
    allowed: true,
    planId: 'free-byok',
    monthlyQuotaUnits: DEFAULT_PRODUCTION_GENERATION_POLICY.monthlyIncludedUnits
  });

  const ledger = new SupabaseUsageLedgerAdapter({
    supabaseUrl: FULL_PROD_ENV.SUPABASE_URL,
    serviceRoleKey: FULL_PROD_ENV.SUPABASE_SERVICE_ROLE_KEY,
    fetcher: mockFetch
  });
  const res = await ledger.reserveAtomic({
    accountId: '11111111-1111-1111-1111-111111111111',
    idempotencyKey: 'idem-000001',
    correlationId: 'corr-1',
    provider: 'deepseek',
    requestedModel: 'deepseek-chat',
    unitsToReserve: 1,
    monthlyQuotaUnits: 120,
    globalDailyUnitCeiling: 5000,
    nowMs: 1_700_000_000_000
  });
  assert.equal(res.kind, 'reserved');
  const settled = await ledger.settle({
    accountId: '11111111-1111-1111-1111-111111111111',
    idempotencyKey: 'idem-000001',
    returnedModel: 'deepseek-chat',
    unitsSettled: 1,
    usage: { source: 'provider-reported', promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    nowMs: 1_700_000_001_000
  });
  assert.equal(settled?.status, 'SETTLED');
  assert.equal(settled?.usage.totalTokens, 30);
  const released = await ledger.release({
    accountId: '11111111-1111-1111-1111-111111111111',
    idempotencyKey: 'idem-000001',
    nowMs: 1_700_000_001_000
  });
  assert.equal(released?.status, 'RELEASED');
  assert.ok(recordedPayloads.length >= 3);
}

async function testUpstashRateLimiterAndEndToEndIsolation() {
  let evalCalls = 0;
  let nextResult: number[] = [1, 1, 1];
  const redisBodies: string[] = [];

  const upstashFetch: typeof fetch = async (_input, init) => {
    evalCalls += 1;
    if (init?.body) redisBodies.push(String(init.body));
    return new Response(JSON.stringify({ result: nextResult }), { status: 200 });
  };

  const limiter = new UpstashRateLimiterAdapter({
    restUrl: FULL_PROD_ENV.UPSTASH_REDIS_REST_URL,
    restToken: FULL_PROD_ENV.UPSTASH_REDIS_REST_TOKEN,
    fetcher: upstashFetch
  });

  const allowed = await limiter.reserve({
    accountId: 'acct-1',
    nowMs: 1_700_000_000_000,
    policy: DEFAULT_PRODUCTION_GENERATION_POLICY
  });
  assert.equal(allowed.allowed, true);
  if (allowed.allowed) {
    await allowed.release();
    await allowed.release(); // idempotent release
  }
  assert.equal(evalCalls, 2);

  nextResult = [0, 1, 1];
  assert.deepEqual(
    await limiter.reserve({ accountId: 'acct-1', nowMs: 1, policy: DEFAULT_PRODUCTION_GENERATION_POLICY }),
    { allowed: false, reason: 'concurrency', retryAfterSeconds: 1 }
  );

  nextResult = [0, 2, 17];
  assert.deepEqual(
    await limiter.reserve({ accountId: 'acct-1', nowMs: 1, policy: DEFAULT_PRODUCTION_GENERATION_POLICY }),
    { allowed: false, reason: 'rate', retryAfterSeconds: 17 }
  );

  // Full production runtime wired with mock fetch -> ensure BYOK key & prompt NEVER touch Supabase/Upstash
  const secretKey = 'sk-byok-adapter-isolation-9999';
  const secretPrompt = 'Internal confidential architecture prompt';
  const networkPayloads: string[] = [];

  const combinedFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.body) networkPayloads.push(String(init.body));
    if (url.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: '11111111-1111-1111-1111-111111111111' }), { status: 200 });
    }
    if (url.includes('/rest/v1/kora_entitlements')) {
      return new Response(JSON.stringify([{ plan_id: 'free-byok', status: 'active', monthly_quota_units: 200 }]), { status: 200 });
    }
    if (url.endsWith('/rest/v1/rpc/kora_reserve_generation')) {
      return new Response(
        JSON.stringify({
          kind: 'reserved',
          entry: {
            account_id: '11111111-1111-1111-1111-111111111111',
            idempotency_key: 'idem-e2e-0001',
            correlation_id: 'corr-e2e',
            provider: 'deepseek',
            requested_model: 'deepseek-chat',
            status: 'RESERVED',
            units_reserved: 1,
            units_settled: 0,
            usage_source: 'unavailable',
            created_at: '2026-11-26T00:00:00Z',
            updated_at: '2026-11-26T00:00:00Z'
          }
        }),
        { status: 200 }
      );
    }
    if (url.endsWith('/rest/v1/rpc/kora_settle_generation')) {
      return new Response(
        JSON.stringify({
          account_id: '11111111-1111-1111-1111-111111111111',
          idempotency_key: 'idem-e2e-0001',
          correlation_id: 'corr-e2e',
          provider: 'deepseek',
          requested_model: 'deepseek-chat',
          returned_model: 'deepseek-chat',
          status: 'SETTLED',
          units_reserved: 1,
          units_settled: 1,
          usage_source: 'provider-reported',
          prompt_tokens: 20,
          completion_tokens: 10,
          total_tokens: 30,
          created_at: '2026-11-26T00:00:00Z',
          updated_at: '2026-11-26T00:00:01Z'
        }),
        { status: 200 }
      );
    }
    if (url.startsWith(FULL_PROD_ENV.UPSTASH_REDIS_REST_URL)) {
      return new Response(JSON.stringify({ result: [1, 1, 1] }), { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  const runtime = resolveGenerationRuntime(FULL_PROD_ENV, combinedFetch);
  const result = await handleParseArchitectureRequest(
    new Request('https://kora.aurel.id.vn/api/parse-architecture', {
      method: 'POST',
      headers: {
        origin: 'https://kora.aurel.id.vn',
        cookie: `${KORA_SESSION_COOKIE_NAME}=valid-jwt`,
        'idempotency-key': 'idem-e2e-0001',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ prompt: secretPrompt, apiKey: secretKey })
    }),
    {
      config: runtime.config,
      adapters: runtime.adapters,
      createParser: ({ apiKey }) => {
        assert.equal(apiKey, secretKey);
        return {
          id: 'deepseek-verified',
          name: 'DeepSeek Verified',
          getModelName: () => 'deepseek-chat',
          async parse() {
            return {
              model: { ...SAMPLE_MODEL, title: 'Private topology marker' },
              issues: [],
              review: {
                version: '1.0', generationAttempts: 1,
                requirements: { entities: [], flows: [], placements: [], exclusions: [], notes: [{ text: 'Private review marker', evidence: secretPrompt }] }
              },
              observation: {
                requestedModel: 'deepseek-chat',
                returnedModel: 'deepseek-chat',
                durationMs: 15,
                usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 }
              }
            };
          }
        };
      }
    }
  );

  assert.equal(result.status, 200);
  const joinedPayloads = networkPayloads.join('\n') + redisBodies.join('\n');
  assert.ok(!joinedPayloads.includes(secretKey), 'BYOK key must never be sent to Supabase or Upstash');
  assert.ok(!joinedPayloads.includes(secretPrompt), 'Prompt must never be sent to Supabase or Upstash');
  assert.ok(!joinedPayloads.includes('Private topology marker'));
  assert.ok(!joinedPayloads.includes('Private review marker'));
}

async function main() {
  await testRuntimeFactoryFailClosed();
  await testSupabaseAuthAdapter();
  await testSupabasePostgresAdapters();
  await testUpstashRateLimiterAndEndToEndIsolation();
  console.log('Step 7 Supabase & Upstash adapter contract tests passed.');
}

main().catch(error => {
  console.error('[FAIL] test-step7-adapters:', error);
  process.exit(1);
});
