import { collectPageView } from '@/lib/analytics-collect';

export async function POST(request: Request) {
  const status = await collectPageView(request, {
    salt: process.env.ANALYTICS_SALT, url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY,
  });
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...(status === 429 ? { 'Retry-After': '60' } : {}) } });
}
