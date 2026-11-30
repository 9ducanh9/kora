export type OriginCheckResult =
  | { ok: true; origin: string }
  | { ok: false; reason: 'missing-origin' | 'cross-site-fetch' | 'origin-not-allowed' };

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Validates Origin and Sec-Fetch-Site headers for cookie-authenticated POST
 * endpoints (Step 7 §5). Rejects missing, malformed, cross-site, or untrusted origins.
 */
export function verifyRequestOrigin(
  request: Request,
  allowedOrigins: readonly string[]
): OriginCheckResult {
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, reason: 'cross-site-fetch' };
  }

  const originHeader = request.headers.get('origin')?.trim();
  if (!originHeader) {
    return { ok: false, reason: 'missing-origin' };
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (!normalizedOrigin) {
    return { ok: false, reason: 'origin-not-allowed' };
  }

  const normalizedAllowed = new Set(
    allowedOrigins.map(normalizeOrigin).filter((item): item is string => item !== null)
  );
  if (!normalizedAllowed.has(normalizedOrigin)) {
    return { ok: false, reason: 'origin-not-allowed' };
  }

  return { ok: true, origin: normalizedOrigin };
}
