import { createHash } from 'node:crypto';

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
export function sessionId(visitor: string, time: number) { return visitor + Math.floor(time / 1800000).toString(16); }
