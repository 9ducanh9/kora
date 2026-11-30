import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { buildSessionCookieHeader } from '@/core/server/adapters/supabaseAuthAdapter';
import { readBoundedJsonBody } from '@/core/server/boundedJsonBody';
import { verifyRequestOrigin } from '@/core/server/originGuard';
import { resolveGenerationRuntime } from '@/core/server/productionRuntime';

const LoginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256)
}).strict();

const MAX_AUTH_BODY_BYTES = 8 * 1024;

export async function POST(req: NextRequest) {
  const isProd = process.env.NODE_ENV === 'production';
  const { config, authAdapter, readiness } = resolveGenerationRuntime(process.env);

  if (readiness.locked || !authAdapter) {
    return NextResponse.json(
      {
        success: false,
        code: 'PUBLIC_LAUNCH_NOT_CONFIGURED',
        error: 'Authentication is not enabled for this deployment.'
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (config.requireOriginCheck) {
    const originCheck = verifyRequestOrigin(req, config.allowedOrigins);
    if (!originCheck.ok) {
      return NextResponse.json(
        { success: false, code: 'INVALID_ORIGIN', error: 'Request origin is not allowed.' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  }

  const bounded = await readBoundedJsonBody(req, MAX_AUTH_BODY_BYTES);
  if (!bounded.ok) {
    return NextResponse.json(
      {
        success: false,
        code: bounded.reason === 'too-large' ? 'REQUEST_TOO_LARGE' : 'INVALID_JSON',
        error: 'Invalid login request payload.'
      },
      { status: bounded.reason === 'too-large' ? 413 : 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(bounded.text);
  } catch {
    return NextResponse.json(
      { success: false, code: 'INVALID_JSON', error: 'Request body must be valid JSON.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const validated = LoginSchema.safeParse(parsedJson);
  if (!validated.success) {
    return NextResponse.json(
      { success: false, code: 'INVALID_REQUEST', error: 'Email and password are required.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const result = await authAdapter.signInWithPassword(validated.data.email, validated.data.password);
  if (!result.ok) {
    return NextResponse.json(
      { success: false, code: result.code, error: result.message },
      { status: result.status, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return NextResponse.json(
    { success: true, accountId: result.accountId },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'Set-Cookie': buildSessionCookieHeader(result.accessToken, {
          secure: isProd,
          maxAgeSeconds: result.expiresInSeconds
        })
      }
    }
  );
}
