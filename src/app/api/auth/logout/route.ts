import { NextRequest, NextResponse } from 'next/server';
import { buildClearSessionCookieHeader } from '@/core/server/adapters/supabaseAuthAdapter';
import { verifyRequestOrigin } from '@/core/server/originGuard';
import { resolveGenerationRuntime } from '@/core/server/productionRuntime';

export async function POST(req: NextRequest) {
  const isProd = process.env.NODE_ENV === 'production';
  const { config, authAdapter } = resolveGenerationRuntime(process.env);

  if (config.requireOriginCheck && config.allowedOrigins.length > 0) {
    const originCheck = verifyRequestOrigin(req, config.allowedOrigins);
    if (!originCheck.ok) {
      return NextResponse.json(
        { success: false, code: 'INVALID_ORIGIN', error: 'Request origin is not allowed.' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  }

  await authAdapter?.signOut(req);

  return NextResponse.json(
    { success: true },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'Set-Cookie': buildClearSessionCookieHeader({ secure: isProd })
      }
    }
  );
}
