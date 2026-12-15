// Per-process fixed-window limiter for the public API routes. It is a brake on runaway clients,
// not a global quota: each serverless instance counts separately and needs no paid service.
export function createRateLimiter(
  { limit, windowMs, maxKeys = 5000 }: { limit: number; windowMs: number; maxKeys?: number },
  now: () => number = Date.now,
) {
  const hits = new Map<string, { start: number; count: number }>();
  function check(key: string): number {
    const t = now();
    const entry = hits.get(key);
    if (!entry || t - entry.start >= windowMs) {
      if (!entry && hits.size >= maxKeys) {
        for (const [k, v] of hits) if (t - v.start >= windowMs) hits.delete(k);
        // Still full of live windows: drop the oldest instead of growing.
        while (hits.size >= maxKeys) hits.delete(hits.keys().next().value as string);
      }
      hits.set(key, { start: t, count: 1 });
      return 0;
    }
    if (entry.count < limit) { entry.count++; return 0; }
    return Math.max(1, Math.ceil((entry.start + windowMs - t) / 1000));
  }
  return Object.assign(check, { size: () => hits.size });
}

export function clientKey(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (forwarded || headers.get("x-real-ip")?.trim() || "unknown").slice(0, 64);
}

/** Returns a 429 response when the caller is over the limit, otherwise null. */
export function rejectIfLimited(limiter: ReturnType<typeof createRateLimiter>, request: Request): Response | null {
  const retry = limiter(clientKey(request.headers));
  return retry ? new Response(null, { status: 429, headers: { "Retry-After": String(retry), "Cache-Control": "no-store" } }) : null;
}
