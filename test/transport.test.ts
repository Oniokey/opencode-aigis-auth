import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { authHeaders, inferenceFetch, normalizeBaseUrl, requestTarget } from '../src/shared/url.js';

const baseUrl = 'https://example.invalid/sub';
const login = { baseUrl, key: 'test-value' };

test('网关 URL 规范化和凭据发送范围', () => {
  for (const suffix of ['', '/', '/v1//', '/v1beta', '/V1BETA/'])
    assert.equal(normalizeBaseUrl(baseUrl + suffix), baseUrl);
  for (const invalid of [
    'ftp://example.org',
    'http://user:secret@example.org',
    'https://example.org?key=secret',
    'file:///tmp',
  ]) {
    assert.throws(() => normalizeBaseUrl(invalid));
  }
  for (const invalid of [
    'https://other.invalid/sub/v1/messages',
    baseUrl + '2/v1/messages',
    baseUrl + '/../v1/messages',
    baseUrl + '/v1/messages/count_tokens',
    baseUrl + '/v1/models/test:unknown',
  ]) {
    assert.throws(() => requestTarget(baseUrl, invalid));
  }
});

test('四协议精确鉴权，保留反代前缀、模型编码、查询参数和扩展头', () => {
  for (const [path, expected] of [
    ['/v1/responses', 'authorization'],
    ['/v1/chat/completions', 'authorization'],
    ['/v1/messages', 'x-api-key'],
    ['/v1/models/x%2Fy:tag:streamGenerateContent', 'x-goog-api-key'],
    ['/v1beta/models/m:countTokens', 'x-goog-api-key'],
  ] as const) {
    const { url, header } = requestTarget(baseUrl, baseUrl + path + '?key=secret&key=other&beta=true');
    assert.equal(header, expected);
    assert.equal(url.pathname, '/sub' + path.replace('/v1/models/', '/v1beta/models/'));
    assert.equal(url.searchParams.has('key'), false);
    assert.equal(url.searchParams.get('beta'), 'true');
    if (path.includes('streamGenerateContent')) assert.equal(url.searchParams.get('alt'), 'sse');
    const headers = authHeaders(
      {
        authorization: 'bad',
        'x-api-key': 'bad',
        'x-goog-api-key': 'bad',
        cookie: 'bad',
        'anthropic-beta': 'test',
      },
      header,
      login.key,
    );
    assert.equal(headers.get(header), header === 'authorization' ? 'Bearer test-value' : 'test-value');
    assert.equal(headers.get('anthropic-beta'), 'test');
    assert.equal([...headers].length, 2);
  }
});

test('Request 合并、透传原始字节和未结束的响应流，未知 401 保持登录', async () => {
  const payload = '{ "model" : "fixture" }';
  const controller = new AbortController();
  const responseBody = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1, 2]));
    },
  });
  const send = inferenceFetch(login, true, async (url, init) => {
    assert.equal(init?.redirect, 'error');
    assert.equal(await new Request(url, init).text(), payload);
    assert.equal(new Headers(init?.headers).get('x-override'), 'yes');
    controller.abort();
    assert.ok(init?.signal?.aborted);
    return new Response(responseBody, {
      status: 401,
      headers: { 'x-magpie-sign-in': 'expired', 'x-aig-error': 'invalid_key' },
    });
  });
  const res = await send(
    new Request(baseUrl + '/v1/responses', { method: 'POST', body: payload, signal: controller.signal }),
    { headers: { 'x-override': 'yes' } },
  );
  assert.equal(res.headers.get('x-magpie-sign-in'), 'kept');
  assert.equal(res.body, responseBody);
  assert.equal(res.status, 401);
  await res.body?.cancel();
});
