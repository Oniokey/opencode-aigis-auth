import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import entry from '../src/index.js';
import { createMagpieHooks } from '../src/hosts/magpie.js';
import { resetUsage } from '../src/hosts/reset-cards.js';
import { mapQuotaToUsage } from '../src/hosts/windows.js';
import type { ApiAuth, Quota, ResetCards } from '../src/shared/contracts.js';

const login = { baseUrl: 'https://gateway.example.invalid/prefix', key: 'fake-key' };
const auth: ApiAuth = { type: 'api', key: login.key, metadata: { baseUrl: login.baseUrl, keyId: '2' } };
const getAuth = async () => auth;
const sample: Quota = JSON.parse(
  readFileSync(new URL('../../test/fixtures/quota.json', import.meta.url), 'utf8'),
);
const cards: ResetCards = JSON.parse(
  readFileSync(new URL('../../test/fixtures/reset-cards.json', import.meta.url), 'utf8'),
);
const quota = { ...sample, resetCards: cards };
const [windowCard, full] = cards.items;
const expected = { cardId: 81, appliedPeriods: ['5h'], skippedPeriods: ['daily'], appliedAt: sample.asOf };

function choices(data = quota) {
  const reading = mapQuotaToUsage(data, Date.parse(data.asOf));
  return resetUsage(login, data, true, reading.windows);
}

test('能力探测、到期时间、只读与 4 / 5 张边界，额度展示与选路保持一致', async () => {
  for (const enabled of [true, false]) {
    const result = await entry.server({ magpie: { cardActions: enabled } });
    assert.ok('auth' in result && typeof result.auth === 'object' && result.auth !== null);
    assert.equal('action' in result.auth, enabled);
  }
  const usage = mapQuotaToUsage(sample, Date.parse(sample.asOf));
  const old = resetUsage(login, quota, false, usage.windows);
  assert.deepEqual(old.resets, {
    count: 2,
    until: windowCard!.expiresAt,
    each: [{ window: 'fiveHour', until: windowCard!.expiresAt }, {}],
  });
  assert.equal(old.actions, undefined);
  assert.ok(usage.windows.slice(-2).every((w) => w.aside && w.display && w.used === undefined));
  const offered = choices();
  const first = offered.actions![0]!;
  assert.match(first.id, /^use_[0-9a-f]{32}$/);
  assert.ok(first.confirm && first.confirms?.zh.includes('跳过'));
  assert.ok(first.confirms?.zh.includes('5 小时'));
  assert.ok(!JSON.stringify(offered).includes(login.key));
  for (const count of [4, 5, 51]) {
    const items = Array.from({ length: Math.min(50, count) }, (_, i) => ({ ...full!, cardId: i + 1 }));
    const view = choices({ ...quota, resetCards: { access: 'use', count, items } });
    assert.equal(view.actions!.length, 4);
    assert.equal(view.actions!.at(-1)!.id === 'more_cards', count > 4);
    assert.equal(view.resets?.each?.length, count > 50 ? undefined : count);
    assert.equal(view.resets?.until, undefined);
  }
});

test('重名套餐按用量顺序区分，超长确认文本只给指引', () => {
  const second = { ...sample.plans[0]!, startsAt: '2026-12-02T00:00:00.000Z' };
  const data = {
    ...quota,
    plans: [...sample.plans, second],
    resetCards: { ...cards, items: [windowCard!, { ...full!, planIndex: 1 }] },
  };
  const view = choices(data);
  assert.match(view.actions![1]!.confirms!.zh, /高优先级 \(2\).*2026-12-02.*5 小时、每月/);
  second.name = '很长的套餐名'.repeat(60);
  const shorter = choices(data);
  assert.deepEqual(
    shorter.actions?.map((a) => a.id),
    [view.actions![0]!.id, 'more_cards'],
  );
});

test('刷新、重启和重排后仍用原卡，禁止自动换卡、换账号和重复提交', async (t) => {
  const choice = choices().actions![0]!;
  const action = createMagpieHooks(true).auth.action!;
  const gate = Promise.withResolvers<Response>();
  let data = structuredClone(quota);
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + login.key);
    assert.equal(init.redirect, 'error');
    if (init.method !== 'POST') {
      assert.ok(url.endsWith('/v1/quota?include=reset_cards'));
      return Response.json(data);
    }
    posts++;
    assert.equal(url, login.baseUrl + '/v1/quota/reset-cards/81/use');
    assert.deepEqual(JSON.parse(String(init.body)), { expectedVersion: windowCard!.version });
    return gate.promise;
  });
  const run = () => action(getAuth, {}, { id: choice.id });
  data.resetCards.items[0]!.version = 'f'.repeat(32);
  await assert.rejects(run(), /重新选择/);
  data.resetCards.items.shift();
  data.resetCards.count--;
  await assert.rejects(run(), /重新选择/);
  data = structuredClone(quota);
  await assert.rejects(
    action(async () => ({ ...auth, metadata: { baseUrl: 'https://other.invalid' } }), {}, choice),
    /重新选择/,
  );
  let reads = 0;
  await assert.rejects(
    action(async () => (++reads === 1 ? auth : { ...auth, key: 'changed' }), {}, choice),
    /重新选择/,
  );
  assert.equal(posts, 0);
  data.resetCards.items.unshift({ ...windowCard!, cardId: 53, expiresAt: '2026-12-17T03:00:00.000Z' });
  data.resetCards.count++;
  const pending = run();
  await assert.rejects(run(), /正在使用/);
  gate.resolve(Response.json(expected));
  assert.match((await pending).messages.zh, /已使用 #81/);
  assert.equal(posts, 1);
});

test('旧网关、越界、重复卡、权限矛盾或失效扩展均无法消费，仍返回基础额度', async (t) => {
  const hooks = createMagpieHooks(true);
  let value: unknown;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...sample, resetCards: value }));
  for (value of [
    undefined,
    {},
    { ...cards, access: 'read' },
    { ...cards, items: [windowCard, windowCard] },
    { ...cards, items: [{ ...windowCard, planIndex: 3 }, full] },
    { ...cards, items: [{ ...windowCard, appliedPeriods: ['weekly'] }, full] },
    { ...cards, items: [{ ...windowCard, expiresAt: sample.asOf }, full] },
  ]) {
    const usage = await hooks.auth.usage(getAuth, {});
    assert.ok('windows' in usage && !usage.actions && !usage.resets);
  }
  value = { access: 'read', count: 1, items: [{ ...full, canUse: false, version: undefined }] };
  const usage = await hooks.auth.usage(getAuth, {});
  assert.ok('windows' in usage && usage.resets?.count === 1);
  assert.ok(usage.actions?.every((a) => a.id === 'more_cards'));
  assert.ok(usage.windows.at(-1)?.display?.includes('仅查看'));
});

test('提交后断线、5xx、响应错卡按结果未知处理，错误脱敏且不自动重试', async (t) => {
  const hooks = createMagpieHooks(true);
  let posts = 0;
  let reply: () => Response;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method !== 'POST') return Response.json(quota);
    posts++;
    return reply();
  });
  const action = () => hooks.auth.action!(getAuth, {}, choices().actions![0]!);
  const refused = (status: number, code: string) =>
    new Response('private message', {
      status,
      headers: { 'x-aig-error': code, 'x-request-id': 'req_public' },
    });
  for (const [respond, pattern] of [
    [
      () => {
        throw new Error('private message');
      },
      /待确认/,
    ],
    [() => refused(503, 'quota_unavailable'), /待确认.*req_public/],
    [() => Response.json({ ...expected, cardId: 82 }), /待确认/],
    [() => refused(409, 'quota_reset_card_used'), /已使用/],
    [() => refused(403, 'quota_reset_forbidden'), /无权/],
  ] as const) {
    reply = respond;
    const before = posts;
    await assert.rejects(
      action(),
      (err) => err instanceof Error && pattern.test(err.message) && !err.message.includes('private'),
    );
    assert.equal(posts, before + 1);
  }
});
