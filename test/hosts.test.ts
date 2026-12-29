import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { Plugin } from '@opencode/plugin';
import type { Config } from '@opencode-ai/plugin';
import entry from '../src/index.js';
import { createMagpieHooks } from '../src/hosts/magpie.js';
import { createOpenCodeV1Hooks } from '../src/hosts/opencode-v1.js';
import { nativeModel } from '../src/hosts/opencode-v2.js';
import { discover } from '../src/client/catalog.js';
import { GatewayError } from '../src/client/http.js';
import { sameAccount } from '../src/client/auth.js';
import type { ApiAuth, CatalogModel, Quota } from '../src/shared/contracts.js';

const sample: Quota = JSON.parse(
  readFileSync(new URL('../../test/fixtures/quota.json', import.meta.url), 'utf8'),
);
const catalog: { models: CatalogModel[] } = JSON.parse(
  readFileSync(new URL('../../test/fixtures/catalog.json', import.meta.url), 'utf8'),
);
const baseUrl = 'https://example.invalid/sub';
const login = { baseUrl, key: 'fake-key' };
const auth: ApiAuth = { type: 'api', key: login.key, metadata: { baseUrl, keyId: '2' } };

test('双入口分派，Magpie 密码框只问一次，metadata 仅含可公开标签', async (t) => {
  const mp = await entry.server({ magpie: {} });
  assert.ok('provider' in mp);
  assert.ok(!('provider' in (await entry.server({}))));
  t.mock.method(globalThis, 'fetch', async () => Response.json(sample));
  const hooks = createMagpieHooks();
  const method = hooks.auth.methods[0]!;
  assert.deepEqual(
    method.prompts.map((p) => p.type),
    ['text', 'password'],
  );
  const result = await method.authorize({ baseUrl: baseUrl + '/v1/', apiKey: login.key });
  assert.equal(result.type, 'success');
  assert.equal(result.key, login.key);
  assert.equal(result.metadata?.keyId, '2');
  assert.equal(result.metadata?.baseUrl, baseUrl);
  assert.ok(JSON.stringify(result.metadata).includes('测试设备'));
  assert.ok(!JSON.stringify(result.metadata).includes(login.key));
  assert.equal(sameAccount(auth, { ...auth, key: 'new-value' }), true);
  assert.equal(sameAccount(auth, { ...auth, metadata: { baseUrl: baseUrl + '/other', keyId: '2' } }), false);
  assert.equal(sameAccount(auth, { ...auth, metadata: { baseUrl, keyId: '3' } }), false);
  const usage = await hooks.auth.usage(async () => auth, {});
  assert.ok('windows' in usage);
});

test('Magpie 声明远程压缩，保持 sealed 子任务能力关闭', async () => {
  const hooks = createMagpieHooks();
  const config: { provider: Record<string, unknown> } = { provider: {} };
  await hooks.config(config);
  const provider = config.provider.aigis as Record<string, unknown>;
  assert.equal(provider.passthrough, true);
  assert.equal(provider.compaction, true);
  assert.equal(provider.seals, undefined);
});

test('Codex 远程压缩请求经 Magpie 原样交给 Aigis Responses', async (t) => {
  const hooks = createMagpieHooks();
  const body = JSON.stringify({
    model: 'gpt-6-luna',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep this opaque' }] },
      { type: 'compaction_trigger' },
    ],
  });
  let seenUrl = '';
  let seenBody = '';
  let seenAuthorization = '';
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    seenUrl = url.href;
    seenBody = typeof init.body === 'string' ? init.body : await new Response(init.body).text();
    seenAuthorization = new Headers(init.headers).get('authorization') ?? '';
    return new Response('ok', { status: 200 });
  });
  const { fetch, baseURL } = await hooks.auth.loader(async () => auth);
  const response = await fetch(baseURL + '/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  assert.equal(response.status, 200);
  assert.equal(seenUrl, baseUrl + '/v1/responses');
  assert.equal(seenBody, body);
  assert.equal(seenAuthorization, 'Bearer ' + login.key);
});

test('Magpie 在目录刷新后读取账号并发，旧网关、错误和非法值不保留上次上限', async (t) => {
  const hooks = createMagpieHooks();
  let maxConcurrency: unknown = 3;
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'kimi-k2' }] });
    return Response.json({ ...catalog, maxConcurrency }, { status });
  });
  const refresh = () => hooks.provider.models({}, { auth });
  assert.equal(hooks.auth.maxConcurrency, undefined);
  for (const n of [3, 7, 2000, undefined, 0, -1, 1.5, '3', Number.MAX_SAFE_INTEGER + 1]) {
    maxConcurrency = n;
    assert.ok((await refresh())['kimi-k2']);
    assert.equal(hooks.auth.maxConcurrency, n === 2000 ? 1000 : n === 3 || n === 7 ? n : undefined);
  }
  maxConcurrency = 5;
  await refresh();
  status = 404;
  assert.ok((await refresh())['kimi-k2']);
  assert.equal(hooks.auth.maxConcurrency, undefined);
  status = 200;
  await refresh();
  status = 503;
  await assert.rejects(refresh(), GatewayError);
  assert.equal(hooks.auth.maxConcurrency, undefined);
});

test('Magpie 并发默认值要求所有账号一致，换 Key 按宿主槽位更新', async (t) => {
  let slot = 'aigis';
  let maxConcurrency: number | undefined = 4;
  const mp = await entry.server({ magpie: { account: () => slot } });
  const hooks = mp as ReturnType<typeof createMagpieHooks>;
  const delayed = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', async () =>
    slot === 'aigis' && maxConcurrency === 4 ? delayed.promise : Response.json({ ...catalog, maxConcurrency }),
  );
  const refresh = (keyId: string) =>
    hooks.provider.models({}, { auth: { ...auth, metadata: { baseUrl, keyId } } });
  const first = refresh('2');
  slot = 'aigis#2';
  await refresh('3');
  assert.equal(hooks.auth.maxConcurrency, undefined);
  delayed.resolve(Response.json(catalog));
  await first;
  assert.equal(hooks.auth.maxConcurrency, 4);
  maxConcurrency = 2;
  await refresh('3');
  assert.equal(hooks.auth.maxConcurrency, undefined);
  slot = 'aigis';
  await refresh('4');
  assert.equal(hooks.auth.maxConcurrency, 2);
  maxConcurrency = undefined;
  await refresh('4');
  assert.equal(hooks.auth.maxConcurrency, undefined);
  await hooks.provider.models({}, {});
  assert.equal(hooks.auth.maxConcurrency, undefined);
});

test('协议和元数据缺失、重复 ID、未知协议及跨账号同名冲突', async (t) => {
  const hooks = createMagpieHooks();
  const first = catalog.models[0]!;
  const unknown = { ...first, id: 'unknown', protocols: ['unknown'] };
  const other = { ...first, meta: null, protocols: ['gemini_generate'] };
  let data = { ...catalog, models: [...catalog.models, first, unknown] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const models = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), ['kimi-k2']);
  assert.deepEqual(models['kimi-k2']?.also, ['@ai-sdk/openai']);
  assert.equal(models['kimi-k2']?.api.url, baseUrl + '/v1');
  assert.deepEqual(models['kimi-k2']?.serviceTiers, ['flex']);
  data = { ...catalog, models: [other] };
  const conflict = await hooks.provider.models({}, { auth: { ...auth, metadata: { baseUrl, keyId: '3' } } });
  assert.equal(conflict['kimi-k2~2']?.api.id, 'kimi-k2');
  assert.equal(conflict['kimi-k2~2']?.api.url, baseUrl + '/v1beta');
  assert.equal(conflict['kimi-k2~2']?.capabilities.toolcall, false);
  data = { ...catalog, models: [] };
  assert.deepEqual(await hooks.provider.models({}, { auth }), {});
});

test('Gemini 只使用原生协议，Magpie 不提供备选协议，OpenCode 两版使用 Google SDK', async (t) => {
  const hydrogen = {
    ...catalog.models[0]!,
    id: 'gemini-4-hydrogen',
    family: null,
    nativeProtocols: ['openai_chat', 'gemini_generate'],
    protocols: ['openai_chat', 'gemini_generate', 'openai_responses', 'anthropic_messages', 'gemini_generate'],
  };
  const neon = { ...hydrogen, id: 'google/gemini-4-neon', family: 'google', meta: null };
  const alias = { ...hydrogen, id: 'team/fast', family: 'Gemini' };
  const data = { ...catalog, models: [hydrogen, neon, alias] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const hooks = createMagpieHooks();
  const models = await hooks.provider.models({}, { auth });
  for (const { id } of data.models) {
    const model = models[id]!;
    assert.deepEqual(model.api, { id, npm: '@ai-sdk/google', url: baseUrl + '/v1beta' });
    assert.deepEqual(model.also, []);
    assert.deepEqual(model.variants, {});
  }
  const cfg: Config = { provider: { aigis: { options: { apiKey: login.key, baseURL: baseUrl } } } };
  await createOpenCodeV1Hooks().config!(cfg);
  assert.deepEqual(cfg.provider!.aigis!.models![hydrogen.id]?.provider, {
    npm: '@ai-sdk/google',
    api: baseUrl + '/v1beta',
  });
  const v2 = nativeModel((await discover(login))[0]!, baseUrl);
  assert.equal(v2.package, '@opencode/ai/providers/google');
  assert.equal(v2.settings?.baseURL, baseUrl + '/v1beta');
});

test('隐藏没有可达原生路径的 Gemini，保留其他模型的协议顺序', async (t) => {
  const mixed = {
    ...catalog.models[0]!,
    nativeProtocols: ['openai_chat', 'gemini_generate'],
    protocols: ['openai_chat', 'gemini_generate'],
  };
  const data = {
    ...catalog,
    models: [
      mixed,
      { ...mixed, id: 'gemini-relay', nativeProtocols: ['openai_chat'] },
      { ...mixed, id: 'gemini-legacy', nativeProtocols: undefined },
      { ...mixed, id: 'gemini-chat', protocols: ['openai_chat'] },
      { ...mixed, id: 'gemini-off', protocols: [] },
    ],
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const models = await createMagpieHooks().provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), [mixed.id]);
  assert.equal(models[mixed.id]?.api.npm, '@ai-sdk/openai-compatible');
  assert.equal(models[mixed.id]?.api.url, baseUrl + '/v1');
  assert.deepEqual(models[mixed.id]?.also, ['@ai-sdk/google']);
});

test('Magpie 手动指定兼容协议时本地拒绝，原生请求不外发内部标记', async (t) => {
  const hooks = createMagpieHooks();
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.deepEqual([...headers], [['x-goog-api-key', login.key]]);
    sent.push(url.href);
    return new Response('ok');
  });
  const { fetch, baseURL } = await hooks.auth.loader(async () => auth);
  const api = { id: 'team/fast', npm: '@ai-sdk/google', url: baseUrl + '/v1beta' };
  const model = { providerID: 'aigis', api, family: 'gemini' };
  const headers = {};
  hooks['chat.headers']({ model }, { headers });
  for (const path of ['/chat/completions', '/responses', '/messages']) {
    const blocked = await fetch(baseURL + path, { method: 'POST', headers });
    assert.equal(blocked.status, 400);
    assert.match(await blocked.text(), /自动/);
  }
  const response = await fetch(baseURL + '/models/team/fast:streamGenerateContent', { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.deepEqual(sent, [baseUrl + '/v1beta/models/team/fast:streamGenerateContent?alt=sse']);
  for (const other of [{ ...model, providerID: 'other' }, { ...model, family: 'other' }]) {
    const output = { headers: {} };
    hooks['chat.headers']({ model: other }, output);
    assert.deepEqual(output.headers, {});
  }
});

test('Magpie 为原生 Responses 的 GPT-6.3 Astra 补齐 Codex 模式，OpenCode 只收到固定档位', async (t) => {
  const fixed = ['low', 'medium', 'high', 'xhigh', 'max'];
  const astra = {
    ...catalog.models[0]!,
    id: 'gpt-6.3-astra',
    protocols: ['openai_responses'],
    nativeProtocols: ['openai_responses'],
    meta: { ...catalog.models[0]!.meta!, supportEfforts: fixed },
  };
  const luna = { ...astra, id: 'gpt-6-luna' };
  const data = { ...catalog, models: [astra, luna] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const hooks = createMagpieHooks();
  const models = await hooks.provider.models({}, { auth });
  const modes = models[astra.id]!.variants!;
  assert.deepEqual(Object.keys(modes), [...fixed, 'ultra', 'persistent']);
  assert.deepEqual(modes.max, { reasoningEffort: 'max' });
  assert.deepEqual(modes.ultra, {});
  assert.deepEqual(modes.persistent, {});
  assert.deepEqual(Object.keys(models[luna.id]!.variants!), fixed);

  const cfg: Config = { provider: { aigis: { options: { apiKey: login.key, baseURL: baseUrl } } } };
  await createOpenCodeV1Hooks().config!(cfg);
  const legacy = cfg.provider!.aigis!.models![astra.id]!;
  assert.ok('variants' in legacy);
  const expected = Object.fromEntries(fixed.map((reasoningEffort) => [reasoningEffort, { reasoningEffort }]));
  assert.deepEqual(legacy.variants, expected);

  data.models = [{ ...astra, nativeProtocols: ['openai_chat'] }];
  const other = await hooks.provider.models({}, { auth: { ...auth, metadata: { baseUrl, keyId: '3' } } });
  assert.deepEqual(Object.keys(other[astra.id + '~2']!.variants!), fixed);
  data.models = [{ ...astra, meta: { ...astra.meta, supportEfforts: ['low', 'high'] } }];
  const limited = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(limited[astra.id]!.variants!), ['low', 'high']);
});

test('登录时额度服务暂不可用，缺 keyId 的两个账号仍隔离协议与窗口', async (t) => {
  const hooks = createMagpieHooks();
  const first = { ...auth, metadata: { baseUrl } };
  const second = { ...first, key: 'another-fake-key' };
  let legacy = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/quota?include=reset_cards')) return Response.json(sample);
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'dev/a' }] });
    if (legacy) return new Response(null, { status: 404 });
    const protocol = new Headers(init.headers).get('authorization') === 'Bearer ' + first.key
      ? 'openai_chat'
      : 'anthropic_messages';
    return Response.json({ ...catalog, models: [{ ...catalog.models[0], id: 'dev/a', protocols: [protocol] }] });
  });
  const models = (input: ApiAuth) => hooks.provider.models({}, { auth: input });
  assert.equal((await models(first))['dev/a']?.api.npm, '@ai-sdk/openai-compatible');
  assert.equal((await models(second))['dev/a~2']?.api.npm, '@ai-sdk/anthropic');
  const usage = await hooks.auth.usage(async () => second, {});
  assert.ok('windows' in usage);
  assert.deepEqual(usage.windows[0]?.models, ['dev/a~2']);
  legacy = true;
  assert.equal((await models(first))['dev/a']?.api.npm, '@ai-sdk/openai-compatible');
  assert.equal((await models(second))['dev/a~2']?.api.id, 'dev/a');
});

test('同一账号更新协议后保留模型名，迟到清单不能覆盖新清单', async (t) => {
  const hooks = createMagpieHooks();
  const delayed = Promise.withResolvers<Response>();
  let call = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    call++;
    if (call === 1) return Response.json(catalog);
    if (call === 2) return delayed.promise;
    return Response.json({
      ...catalog,
      maxConcurrency: 6,
      models: [{ ...catalog.models[0], protocols: ['anthropic_messages'] }],
    });
  });
  await hooks.provider.models({}, { auth });
  const stale = hooks.provider.models({}, { auth });
  const updated = await hooks.provider.models({}, { auth });
  assert.equal(updated['kimi-k2']?.api.npm, '@ai-sdk/anthropic');
  delayed.resolve(Response.json({ ...catalog, maxConcurrency: 2 }));
  await assert.rejects(stale, { name: 'AbortError' });
  assert.equal(hooks.auth.maxConcurrency, 6);
});

test('仅明确的网关凭据失效会标记 expired，拒绝和暂时故障不会误清空目录', async (t) => {
  const hooks = createMagpieHooks();
  let status = 401,
    code = '';
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('never echo this', { status, headers: { 'x-aig-error': code } }),
  );
  for (const [http, reason] of [
    [401, ''],
    [401, 'key_expired'],
    [401, 'missing_key'],
    [401, 'account_disabled'],
    [403, 'ip_denied'],
    [429, 'auth_rate_limited'],
    [503, 'quota_unavailable'],
  ] as const) {
    status = http;
    code = reason;
    const signIn = reason === 'key_expired' ? 'expired' : 'kept';
    const result = await hooks.auth.usage(async () => auth, {});
    assert.ok('error' in result && !result.error.includes('never echo this'));
    assert.equal(result.signIn, signIn);
    await assert.rejects(
      hooks.provider.models({}, { auth }),
      (err) => err instanceof GatewayError && err.signIn === signIn,
    );
  }
});

test('旧网关可验活，只复用当前账号可信的协议，取消立即停止', async (t) => {
  const hooks = createMagpieHooks();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    options.signal?.throwIfAborted();
    calls.push(url);
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'kimi-k2' }, { id: 'other' }] });
    return new Response(null, { status: 404 });
  });
  const loginResult = await hooks.auth.methods[0]!.authorize({ baseUrl, apiKey: login.key });
  assert.equal(loginResult.type, 'success');
  assert.equal(loginResult.metadata?.email, 'example.invalid/sub');
  await assert.rejects(discover(login), /升级/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(discover(login, controller.signal), { name: 'AbortError' });
  assert.equal(calls.length, 4);
});

test('V1 使用内置密码框，展开的环境变量用于 config 注入并保留显式模型', async (t) => {
  const hooks = createOpenCodeV1Hooks();
  assert.deepEqual(
    hooks.auth?.methods[0]?.prompts?.map((p) => p.key),
    ['baseUrl'],
  );
  assert.equal(hooks.auth?.methods[0]?.authorize, undefined);
  t.mock.method(globalThis, 'fetch', async () => Response.json(catalog));
  const cfg: Config = {
    provider: {
      aigis: { options: { apiKey: login.key, baseURL: baseUrl }, models: { own: { name: '本地' } } },
    },
  };
  await hooks.config!(cfg);
  const provider = cfg.provider!.aigis!;
  assert.equal(provider.options?.baseURL, undefined);
  assert.deepEqual(provider.models?.['kimi-k2']?.provider, {
    npm: '@ai-sdk/openai-compatible',
    api: baseUrl + '/v1',
  });
  assert.equal(provider.models?.own?.name, '本地');
});

test('V2 连接切换丢弃迟到响应，注销后清空专属目录', async (t) => {
  let active: string | undefined = 'startup';
  const models: string[] = [];
  let project: () => void = () => {};
  let push!: () => void;
  const events = new ReadableStream<{ type: string }>({
    start(controller) {
      push = () => controller.enqueue({ type: 'credential.updated' });
    },
  });
  function reapply() {
    models.length = 0;
    project();
  }
  type Editor = Parameters<Parameters<Plugin.Context['provider']['transform']>[0]>[0];
  type Transform = (editor: Pick<Editor, 'add'>) => void;
  const ctx = {
    integration: {
      transform: async () => {},
      connection: {
        active: async () => (active ? { type: 'credential', id: active } : undefined),
        resolve: async ({ id }: { id: string }) => ({
          type: 'key',
          key: 'fake-key',
          metadata: { baseUrl: baseUrl + '/' + id },
        }),
        status: async () => {},
      },
    },
    provider: {
      transform: async (fn: Transform) => {
        project = () => fn({ add: ({ models: items }) => models.push(...items.map((m) => m.id)) });
        reapply();
      },
      reload: async () => reapply(),
    },
    session: { hook: async () => {} },
    event: { subscribe: () => events },
  };
  const startup = Promise.withResolvers<Response>();
  const lag = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/startup/')) return startup.promise;
    if (url.includes('/slow/')) return lag.promise;
    return Response.json({ ...catalog, models: [{ ...catalog.models[0], id: active }] });
  });
  const ready = entry.setup(ctx);
  await tick();
  active = 'first';
  push();
  await tick();
  startup.resolve(Response.json(catalog));
  const stop = await ready;
  assert.deepEqual(models, ['first']);
  active = 'slow';
  push();
  await tick();
  active = 'second';
  push();
  await tick();
  assert.deepEqual(models, ['second']);
  lag.resolve(Response.json(catalog));
  await tick();
  assert.deepEqual(models, ['second']);
  active = undefined;
  push();
  await tick();
  assert.deepEqual(models, []);
  stop();
});
