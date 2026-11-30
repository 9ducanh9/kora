import { NextRequest, NextResponse } from 'next/server';
import { VerifiedDeepSeekArchitectureParser } from '@/core/ai/providers/verifiedDeepseek.parser';
import { handleParseArchitectureRequest } from '@/core/server/generationOrchestrator';
import { resolveGenerationRuntime } from '@/core/server/productionRuntime';

export async function POST(req: NextRequest) {
  const { config, adapters } = resolveGenerationRuntime(process.env);
  const result = await handleParseArchitectureRequest(req, {
    config,
    adapters,
    createParser: ({ apiKey }) => new VerifiedDeepSeekArchitectureParser(apiKey),
    localEnvApiKey: () => process.env.DEEPSEEK_KEY || process.env.DEEPSEEK_API_KEY,
    logEvent: event => {
      if (event.status >= 500) {
        console.error('[parse-architecture]', JSON.stringify(event));
      }
    }
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers
  });
}
