import { NextResponse } from 'next/server';
import { resolveGenerationRuntime } from '@/core/server/productionRuntime';

export const dynamic = 'force-dynamic';

/** Readiness for public generation is separate from editor liveness and fails closed when unconfigured. */
export async function GET() {
  const isProd = process.env.NODE_ENV === 'production';
  const { readiness } = resolveGenerationRuntime(process.env);

  return NextResponse.json(
    {
      status: readiness.ready ? 'ready' : 'not_ready',
      generation: readiness.locked ? 'disabled' : isProd ? 'byok' : 'local'
    },
    {
      status: readiness.ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' }
    }
  );
}
