import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { classifyAgent, isBot, sanitizePath, visitorId, sessionId } from './analytics-collect.ts';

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

test('visitor hashes change daily and sessions change every 30 minutes', () => {
  const a = visitorId('salt', '2026-12-15', '127.0.0.1', 'agent');
  assert.match(a, /^[a-f0-9]{32}$/);
  assert.equal(a, visitorId('salt', '2026-12-15', '127.0.0.1', 'agent'));
  assert.notEqual(a, visitorId('salt', '2026-12-16', '127.0.0.1', 'agent'));
  assert.match(sessionId(a, 0), /^[a-f0-9]{1,64}$/);
  assert.notEqual(sessionId(a, 0), sessionId(a, 1800000));
});
