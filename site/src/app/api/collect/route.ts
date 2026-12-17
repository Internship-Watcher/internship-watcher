import { randomBytes } from 'node:crypto';
import { classifyAgent, isBot, sanitizePath, visitorId } from '@/lib/analytics-collect';

export async function POST(request: Request) {
  try {
    const salt = process.env.ANALYTICS_SALT;
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const ua = request.headers.get('user-agent') ?? '';
    if (!salt || !url || !key || isBot(ua) || request.headers.get('dnt') === '1') return new Response(null, { status: 204 });
    const body = await request.json().catch(() => null);
    const path = sanitizePath(body?.path);
    if (!path) return new Response(null, { status: 204 });
    let referrer: string | null = null;
    try { if (typeof body.referrer === 'string') referrer = new URL(body.referrer).hostname.slice(0, 64) || null; } catch { /* Invalid referrer. */ }
    const time = Date.now();
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? '';
    const visitor = visitorId(salt, new Date(time).toISOString().slice(0, 10), ip, ua);
    const agent = classifyAgent(ua);
    const result = await fetch(`${url}/rest/v1/rpc/track_page_view`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000), headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_path: path, p_referrer_host: referrer, p_country: request.headers.get('x-vercel-ip-country')?.slice(0, 64) ?? null, p_device: agent.device, p_browser: agent.browser, p_os: agent.os, p_visitor: visitor, p_session: randomBytes(16).toString('hex') }),
    });
    if (!result.ok) console.warn('Analytics write rejected', result.status);
  } catch { console.warn('Analytics collection unavailable'); }
  return new Response(null, { status: 204 });
}
