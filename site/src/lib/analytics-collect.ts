import { createHash, randomBytes } from 'node:crypto';

export function isBot(ua: string) { return /bot|crawler|spider|slurp|facebookexternalhit|preview|headless/i.test(ua); }
export function classifyAgent(ua: string) {
  const device = /ipad|tablet|android(?!.*mobile)/i.test(ua) ? 'tablet' : /mobile|iphone|ipod|android/i.test(ua) ? 'mobile' : 'desktop';
  const browser = /edg\//i.test(ua) ? 'Edge' : /opr\//i.test(ua) ? 'Opera' : /firefox|fxios/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'Other';
  const os = /iphone|ipad|ipod/i.test(ua) ? 'iOS' : /android/i.test(ua) ? 'Android' : /windows/i.test(ua) ? 'Windows' : /mac os/i.test(ua) ? 'macOS' : /linux/i.test(ua) ? 'Linux' : 'Other';
  return { device, browser, os };
}
export function sanitizePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim().split(/[?#]/, 1)[0];
  if (!path.startsWith('/') || path.startsWith('//') || path.length > 300 || /[\x00-\x1f\x7f\\]/.test(path) || path === '/api' || path.startsWith('/api/')) return null;
  return path;
}
export function visitorId(salt: string, day: string, ip: string, ua: string) { return createHash('sha256').update(salt + day + ip + ua).digest('hex').slice(0, 32); }

export type CollectEnv = { salt?: string; url?: string; key?: string };
export type CollectDeps = { fetch: typeof fetch; now: () => number; session: () => string };
const defaultDeps: CollectDeps = { fetch: (...args) => fetch(...args), now: Date.now, session: () => randomBytes(16).toString('hex') };

/** Records one page view through the service-only RPC. Never throws and never logs visitor details. */
export async function collectPageView(request: Request, env: CollectEnv, deps: CollectDeps = defaultDeps): Promise<void> {
  try {
    const { salt, url, key } = env;
    const ua = request.headers.get('user-agent') ?? '';
    if (!salt || !url || !key || isBot(ua) || request.headers.get('dnt') === '1') return;
    const body = await request.json().catch(() => null);
    const path = sanitizePath(body?.path);
    if (!path) return;
    let referrer: string | null = null;
    try {
      // Navigation within the site is not a referral.
      const host = typeof body.referrer === 'string' ? new URL(body.referrer).hostname : '';
      if (host && host !== new URL(request.url).hostname) referrer = host.slice(0, 64);
    } catch { /* Invalid referrer. */ }
    const time = deps.now();
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? '';
    const visitor = visitorId(salt, new Date(time).toISOString().slice(0, 10), ip, ua);
    const agent = classifyAgent(ua);
    const result = await deps.fetch(`${url}/rest/v1/rpc/track_page_view`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000), headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_path: path, p_referrer_host: referrer, p_country: request.headers.get('x-vercel-ip-country')?.slice(0, 64) ?? null, p_device: agent.device, p_browser: agent.browser, p_os: agent.os, p_visitor: visitor, p_session: deps.session() }),
    });
    if (!result.ok) console.warn('Analytics write rejected', result.status);
  } catch { console.warn('Analytics collection unavailable'); }
}
