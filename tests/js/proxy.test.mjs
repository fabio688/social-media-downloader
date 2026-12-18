// Run with: node --test tests/js/
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ORIGIN, UNAVAILABLE_MESSAGE, proxyToOrigin, resolveOrigin } from '../../cloudflare/proxy.js';

function recordingFetch(response) {
  const calls = [];
  const fetchImpl = async (request) => {
    calls.push(request);
    if (response instanceof Error) throw response;
    return typeof response === 'function' ? response(request) : response;
  };
  return { calls, fetchImpl };
}

test('resolveOrigin uses the configured https origin and ignores anything else', () => {
  assert.equal(resolveOrigin({}), DEFAULT_ORIGIN);
  assert.equal(resolveOrigin({ RENDER_ORIGIN: 'https://example.onrender.com/' }), 'https://example.onrender.com');
  assert.equal(resolveOrigin({ RENDER_ORIGIN: 'http://insecure.example.com' }), DEFAULT_ORIGIN);
  assert.equal(resolveOrigin({ RENDER_ORIGIN: 'not a url' }), DEFAULT_ORIGIN);
});

test('forwards path, query, method, headers and body to the Render origin', async () => {
  const { calls, fetchImpl } = recordingFetch(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const request = new Request('https://tools.antea.ai/api/extract?x=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Test': 'yes' }, body: '{"url":"https://instagram.com/p/1"}',
  });
  const response = await proxyToOrigin(request, {}, fetchImpl);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const sent = calls[0];
  assert.equal(sent.url, `${DEFAULT_ORIGIN}/api/extract?x=1`);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.headers.get('x-test'), 'yes');
  assert.equal(sent.headers.get('x-forwarded-host'), 'tools.antea.ai');
  assert.equal(await sent.text(), '{"url":"https://instagram.com/p/1"}');
});

test('streams downloads back with their headers untouched', async () => {
  const { fetchImpl } = recordingFetch(new Response('VIDEO', {
    status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Disposition': 'attachment; filename="a.mp4"' },
  }));
  const response = await proxyToOrigin(new Request('https://tools.antea.ai/api/proxy-download?url=x'), {}, fetchImpl);
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="a.mp4"');
  assert.equal(await response.text(), 'VIDEO');
});

test('origin errors from the app itself are passed through unchanged', async () => {
  const { fetchImpl } = recordingFetch(new Response('{"error":"Link non valido."}', { status: 400 }));
  const response = await proxyToOrigin(new Request('https://tools.antea.ai/api/extract', { method: 'POST', body: '{}' }), {}, fetchImpl);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Link non valido.' });
});

test('when Render cannot start the server, the API answers with a clear Italian message', async () => {
  const { fetchImpl } = recordingFetch(new Response('', { status: 503, headers: { 'x-render-routing': 'hibernate-wake-error' } }));
  const response = await proxyToOrigin(new Request('https://tools.antea.ai/api/extract', { method: 'POST', body: '{}' }), {}, fetchImpl);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { error: UNAVAILABLE_MESSAGE });
});

test('a network failure towards Render also gives the clear message', async () => {
  const { fetchImpl } = recordingFetch(new Error('connection refused'));
  const response = await proxyToOrigin(new Request('https://tools.antea.ai/healthz'), {}, fetchImpl);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: UNAVAILABLE_MESSAGE });
});
