import { NextRequest, NextResponse } from 'next/server';
import { resolveGenerationRuntime } from '@/core/server/productionRuntime';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const isProd = process.env.NODE_ENV === 'production';
  const { authAdapter, readiness } = resolveGenerationRuntime(process.env);
  const mode = readiness.locked ? 'disabled' : isProd ? 'byok' : 'local';

  if (readiness.locked || !authAdapter) {
    return NextResponse.json(
      {
        authenticated: false,
        generationReady: readiness.ready,
        mode
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'no-store' }
      }
    );
  }

  const auth = await authAdapter.authenticate(req);
  if (!auth.authenticated) {
    return NextResponse.json(
      {
        authenticated: false,
        generationReady: readiness.ready,
        mode
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'no-store' }
      }
    );
  }

  return NextResponse.json(
    {
      authenticated: true,
      accountId: auth.user.accountId,
      generationReady: readiness.ready,
      mode
    },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store' }
    }
  );
}
