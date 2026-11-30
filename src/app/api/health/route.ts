import { NextResponse } from 'next/server';
import { resolveGenerationRuntime } from '@/core/server/productionRuntime';

export const dynamic = 'force-dynamic';

export async function GET() {
  const isProd = process.env.NODE_ENV === 'production';
  const { readiness } = resolveGenerationRuntime(process.env);

  return NextResponse.json(
    {
      status: 'ok',
      generation: readiness.locked ? 'disabled' : isProd ? 'byok' : 'local'
    },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store' }
    }
  );
}
