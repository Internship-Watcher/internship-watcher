import { createHash, randomBytes } from 'node:crypto';
import { clientKey, createRateLimiter } from './rate-limit.ts';

export function isBot(ua: string) { return /bot|crawler|spider|slurp|facebookexternalhit|preview|headless/i.test(ua); }
export function classifyAgent(ua: string) {
  const device = /ipad|tablet|android(?!.*mobile)/i.test(ua) ? 'tablet' : /mobile|iphone|ipod|android/i.test(ua) ? 'mobile' : 'desktop';
  const browser = /edg\//i.test(ua) ? 'Edge' : /opr\//i.test(ua) ? 'Opera' : /firefox|fxios/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'Other';
  const os = /iphone|ipad|ipod/i.test(ua) ? 'iOS' : /android/i.test(ua) ? 'Android' : /windows/i.test(ua) ? 'Windows' : /mac os/i.test(ua) ? 'macOS' : /linux/i.test(ua) ? 'Linux' : 'Other';
  return { device, browser, os };
}
// Only these page templates are recorded. A path is user-controlled text and can carry an email or
// token in any segment, so anything else is stored as one fixed label. Add a template here, with
// variable segments written as :name, when a new dynamic page ships.
const ROUTES = ['/', '/tracker', '/settings', '/status', '/analytics', '/login', '/privacy', '/terms', '/phone-alerts'];
const UNKNOWN_ROUTE = '/other';
const MAX_BODY_BYTES = 2048;

export function sanitizePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().split(/[?#]/, 1)[0];
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.length > 300 || /[\x00-\x1f\x7f\\]/.test(raw) || raw === '/api' || raw.startsWith('/api/')) return null;
  const path = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  const segments = path.split('/').slice(1);
  const template = ROUTES.find((route) => {
    const parts = route.split('/').slice(1);
    return parts.length === segments.length && parts.every((part, i) => part.startsWith(':') ? segments[i] !== '' : part === segments[i]);
  });
  return template ?? UNKNOWN_ROUTE;
}
export function visitorId(salt: string, day: string, ip: string, ua: string) { return createHash('sha256').update(salt + day + ip + ua).digest('hex').slice(0, 32); }

export type CollectEnv = { salt?: string; url?: string; key?: string };
export type CollectDeps = { fetch: typeof fetch; now: () => number; session: () => string; limiter?: ReturnType<typeof createRateLimiter> };
// Per client address and per server instance; the SQL visitor guard stays as the second line of defence.
const defaultLimiter = createRateLimiter({ limit: 120, windowMs: 60_000 });
const defaultDeps: CollectDeps = { fetch: (...args) => fetch(...args), now: Date.now, session: () => randomBytes(16).toString('hex') };

/** Reads at most `max` bytes of the body, or returns null when it is larger. */
export async function readBounded(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Records one page view through the service-only RPC. Never throws and never logs visitor details.
 * Returns the HTTP status to answer with: 429 over the per-address quota, 413 for an oversized body.
 */
export async function collectPageView(request: Request, env: CollectEnv, deps: Partial<CollectDeps> = {}): Promise<number> {
  try {
    const { salt, url, key } = env;
    const { fetch: send, now, session, limiter } = { ...defaultDeps, ...deps };
    // Throttle by the platform-supplied client address before reading or parsing anything.
    if ((limiter ?? defaultLimiter)(clientKey(request.headers))) return 429;
    const ua = request.headers.get('user-agent') ?? '';
    if (!salt || !url || !key || isBot(ua) || request.headers.get('dnt') === '1') return 204;
    const text = await readBounded(request, MAX_BODY_BYTES);
    if (text === null) return 413;
    let body: { path?: unknown; referrer?: unknown } | null = null;
    try { body = JSON.parse(text); } catch { /* Not JSON. */ }
    const path = sanitizePath(body?.path);
    if (!body || !path) return 204;
    let referrer: string | null = null;
    try {
      // Navigation within the site is not a referral.
      const host = typeof body.referrer === 'string' ? new URL(body.referrer).hostname : '';
      if (host && host !== new URL(request.url).hostname) referrer = host.slice(0, 64);
    } catch { /* Invalid referrer. */ }
    const time = now();
    const ip = clientKey(request.headers);
    const visitor = visitorId(salt, new Date(time).toISOString().slice(0, 10), ip, ua);
    const agent = classifyAgent(ua);
    const result = await send(`${url}/rest/v1/rpc/track_page_view`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000), headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_path: path, p_referrer_host: referrer, p_country: request.headers.get('x-vercel-ip-country')?.slice(0, 64) ?? null, p_device: agent.device, p_browser: agent.browser, p_os: agent.os, p_visitor: visitor, p_session: session() }),
    });
    if (!result.ok) console.warn('Analytics write rejected', result.status);
  } catch { console.warn('Analytics collection unavailable'); }
  return 204;
}
