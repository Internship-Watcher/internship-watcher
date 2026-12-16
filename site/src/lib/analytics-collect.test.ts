import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { classifyAgent, collectPageView, isBot, sanitizePath, visitorId } from './analytics-collect.ts';

test('classifies common user agents and filters bots', () => {
  assert.deepEqual(classifyAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1'), { device: 'mobile', browser: 'Safari', os: 'iOS' });
  assert.deepEqual(classifyAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'), { device: 'desktop', browser: 'Chrome', os: 'Windows' });
  assert.equal(isBot('Googlebot/2.1'), true);
});

test('strips query and fragment, rejects unsafe and API paths', () => {
  assert.equal(sanitizePath('/jobs?token=secret#top'), '/jobs');
  assert.equal(sanitizePath('/api/private'), null);
  assert.equal(sanitizePath('//evil.test'), null);
  assert.equal(sanitizePath('/' + 'a'.repeat(301)), null);
});

test('visitor hashes change daily', () => {
  const a = visitorId('salt', '2026-12-15', '127.0.0.1', 'agent');
  assert.match(a, /^[a-f0-9]{32}$/);
  assert.equal(a, visitorId('salt', '2026-12-15', '127.0.0.1', 'agent'));
  assert.notEqual(a, visitorId('salt', '2026-12-16', '127.0.0.1', 'agent'));
});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
const ENV = { salt: 'salt', url: 'https://db.test', key: 'service-key' };
function collectRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://intrn.test/api/collect', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'user-agent': UA, 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'x-vercel-ip-country': 'US', ...headers } });
}
function collector(response: Response | Error = new Response(null, { status: 204 })) {
  const calls: { url: string; init: RequestInit }[] = [];
  const deps = { now: () => Date.parse('2026-12-15T12:00:00Z'), session: () => 'ab'.repeat(16),
    fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); if (response instanceof Error) throw response; return response; }) as typeof fetch };
  return { calls, deps };
}

test('collect writes one sanitized page view with the server key', async () => {
  const { calls, deps } = collector();
  await collectPageView(collectRequest({ path: '/jobs?q=x', referrer: 'https://www.google.com/search?q=intern' }), ENV, deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://db.test/rest/v1/rpc/track_page_view');
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer service-key');
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body, { p_path: '/jobs', p_referrer_host: 'www.google.com', p_country: 'US', p_device: 'desktop', p_browser: 'Chrome', p_os: 'Windows',
    p_visitor: visitorId('salt', '2026-12-15', '203.0.113.9', UA), p_session: 'ab'.repeat(16) });
  assert.doesNotMatch(String(calls[0].init.body), /203\.0\.113\.9|Mozilla/);
});

test('collect skips DNT, bots, missing server config and invalid bodies', async () => {
  const cases: [Request, typeof ENV | Partial<typeof ENV>][] = [
    [collectRequest({ path: '/' }, { dnt: '1' }), ENV],
    [collectRequest({ path: '/' }, { 'user-agent': 'Googlebot/2.1' }), ENV],
    [collectRequest({ path: '/' }), { ...ENV, key: undefined }],
    [collectRequest({ path: '/' }), { ...ENV, salt: '' }],
    [collectRequest('not json'), ENV],
    [collectRequest(null), ENV],
    [collectRequest(['/']), ENV],
    [collectRequest({ path: '/api/feed' }), ENV],
  ];
  for (const [request, env] of cases) {
    const { calls, deps } = collector();
    await collectPageView(request, env, deps);
    assert.equal(calls.length, 0);
  }
});

test('collect reports rejected or failed writes without visitor details', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  await collectPageView(collectRequest({ path: '/' }), ENV, collector(new Response('no', { status: 401 })).deps);
  await collectPageView(collectRequest({ path: '/' }), ENV, collector(new Error('connect 203.0.113.9')).deps);
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments), [['Analytics write rejected', 401], ['Analytics collection unavailable']]);
});

test('collect does not count the site itself as a referrer', async () => {
  for (const referrer of ['https://intrn.test/jobs', 'https://INTRN.test:443/']) {
    const { calls, deps } = collector();
    await collectPageView(collectRequest({ path: '/tracker', referrer }), ENV, deps);
    assert.equal(JSON.parse(String(calls[0].init.body)).p_referrer_host, null);
  }
});
