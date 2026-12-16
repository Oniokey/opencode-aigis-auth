import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mapQuotaToUsage } from '../src/hosts/windows.js';
import { formatCny, parseMicro } from '../src/shared/money.js';
import type { Quota } from '../src/shared/contracts.js';

const sample: Quota = JSON.parse(
  readFileSync(new URL('../../test/fixtures/quota.json', import.meta.url), 'utf8'),
);
const now = Date.parse(sample.asOf);

test('脱敏套餐有多个周期，5h 未开始，月周期展示请求数并提供 Pace', () => {
  const usage = mapQuotaToUsage(sample, now);
  assert.equal(usage.balance, '¥10.00');
  assert.deepEqual(usage.windows[0], { name: '5 hours', models: ['dev/a'], used: 0, aside: true });
  assert.deepEqual(usage.windows[1], {
    name: 'Monthly',
    models: ['dev/a'],
    used: 50,
    unit: 'requests',
    amount: 1,
    limit: 2,
    span: 31 * 86400,
    resetsAt: '2026-12-31T16:00:00.000Z',
    aside: true,
  });
  assert.deepEqual(usage.windows[2], {
    name: '即将过期划拨',
    balanceText: '¥10.00',
    balance: 10,
    unit: 'CNY',
    aside: true,
    runsOutAt: sample.balance.soonestExpiry!.expiresAt,
    runsOut: 10,
  });
});

test('纯余额保留微小正数，负余额仅在文本保留符号，到期提醒独立且不过时', () => {
  const quota = structuredClone(sample);
  quota.plans = [];
  quota.availability = [{ model: 'dev/a', state: 'balance' }];
  assert.equal(mapQuotaToUsage(quota, now).windows.length, 2);
  assert.equal(mapQuotaToUsage(quota, now + 86400000).windows.length, 1);
  quota.balance.soonestExpiry = null;
  for (const micro of ['1', '9999']) {
    quota.balance.remainingMicro = micro;
    const [wallet] = mapQuotaToUsage(quota, now).windows;
    assert.equal(wallet?.balanceText, '¥0.00');
    assert.ok(wallet?.balance && wallet.balance > 0);
    assert.equal(wallet.aside, false);
  }
  quota.balance.remainingMicro = '-1234567';
  const [negative] = mapQuotaToUsage(quota, now).windows;
  assert.equal(negative?.balance, 0);
  assert.equal(negative?.balanceText, '-¥1.23');
  assert.equal(formatCny(9007199254740991999n), '¥9,007,199,254,740.99');
  assert.throws(() => parseMicro('1.2'));
});

test('只有单一明确耗尽的阻断窗口允许参与路由，98%、临时占用、余额兜底和过期快照只展示', () => {
  const q = structuredClone(sample);
  const plan = q.plans[0]!;
  plan.coversAllVisibleModels = true;
  plan.allowedModels = [];
  plan.periods.shift();
  const period = plan.periods[0]!;
  period.limits = { tokens: 100000 };
  for (const tokens of [98000, 99999, 100000]) {
    period.used.tokens = tokens;
    assert.equal(mapQuotaToUsage(q, now).windows[0]?.aside, true);
  }
  q.availability = [{ model: 'dev/a', state: 'exhausted' }];
  assert.equal(mapQuotaToUsage(q, now).windows[0]?.aside, false);
  assert.equal(mapQuotaToUsage(q, now + 60000).windows[0]?.aside, true);
  plan.overflow = 'balance';
  assert.equal(mapQuotaToUsage(q, now).windows[0]?.aside, true);
  plan.overflow = 'block';
  q.plans.push(structuredClone(plan));
  const rows = mapQuotaToUsage(q, now).windows;
  assert.ok(rows.every((row) => row.aside && !('credits' in row)));
  assert.notEqual(rows[0]?.name, rows[1]?.name);
});

test('金额、请求、Tokens、各份类别分别展示，零覆盖不产生全局窗口', () => {
  const q = structuredClone(sample);
  const plan = q.plans[0]!;
  plan.quotaDisplay = 'amount';
  plan.periods.shift();
  const period = plan.periods[0]!;
  period.limits = { budget_micro: '1000000', requests: 1, tokens: 100, shares: { image: 10, second: 5 } };
  period.used = { budgetUsedMicro: '100000', tokens: 50, requests: 1, sharesUsed: { image: 4 } };
  period.budgetUsedPct = 10;
  const rows = mapQuotaToUsage(q, now).windows;
  assert.deepEqual(
    rows.slice(0, 5).map((row) => [row.unit, row.used]),
    [
      ['CNY', 10],
      ['tokens', 50],
      ['requests', 100],
      ['image', 40],
      ['second', 0],
    ],
  );
  plan.quotaDisplay = 'percent';
  assert.ok(!('amount' in mapQuotaToUsage(q, now).windows[0]!));
  plan.allowedModels = [];
  assert.deepEqual(
    mapQuotaToUsage(q, now).windows.map((row) => row.name),
    ['即将过期划拨'],
  );
});
