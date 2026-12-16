import type { Period, Plan, Quota } from '../shared/contracts.js';
import { amount, formatCny, parseMicro } from '../shared/money.js';

export interface UsageWindow {
  name: string;
  used?: number;
  resetsAt?: string;
  span?: number;
  amount?: number;
  limit?: number;
  unit?: string;
  models?: string[];
  aside?: boolean;
  balance?: number;
  balanceText?: string;
  runsOutAt?: string;
  runsOut?: number;
  display?: string;
}

const labels = new Map([
  ['5h', '5 hours'],
  ['daily', 'Daily'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
]);

function dimensions(period: Period, percent: boolean): UsageWindow[] {
  const { used, limits, budgetUsedPct } = period;
  const result: UsageWindow[] = [];
  if (typeof budgetUsedPct === 'number' && Number.isFinite(budgetUsedPct)) {
    const row: UsageWindow = { name: '预算', used: Math.max(0, Math.min(100, budgetUsedPct)) };
    if (!percent && limits.budget_micro != null && used.budgetUsedMicro != null) {
      row.amount = amount(parseMicro(used.budgetUsedMicro));
      row.limit = amount(parseMicro(limits.budget_micro));
      row.unit = 'CNY';
    }
    result.push(row);
  }
  const count = (unit: string, value: number, limit?: number) => {
    if (limit === undefined) return;
    if (!Number.isFinite(value) || !Number.isFinite(limit) || limit <= 0) throw new Error('无效的计数限额');
    const capped = Math.min(limit, Math.max(0, value));
    result.push({ name: unit, used: (capped / limit) * 100, amount: capped, limit, unit });
  };
  count('tokens', used.tokens, limits.tokens);
  count('requests', used.requests, limits.requests);
  for (const [unit, limit] of Object.entries(limits.shares ?? {})) {
    count(unit, used.sharesUsed[unit] ?? 0, limit);
  }
  return result;
}

function planWindows(plan: Plan, prefix: string, aliases: Map<string, string>): UsageWindow[] {
  if (!plan.coversAllVisibleModels && !plan.allowedModels.length) return [];
  const windows: UsageWindow[] = [];
  for (const period of plan.periods) {
    const rows = dimensions(period, plan.quotaDisplay !== 'amount');
    const name = prefix + (labels.get(period.period) ?? period.period);
    for (const row of rows) {
      row.name = rows.length > 1 ? name + ' · ' + row.name : name;
      row.aside = true;
      if (!plan.coversAllVisibleModels) row.models = plan.allowedModels.map((id) => aliases.get(id) ?? id);
      if (period.windowStart && period.windowEnd) {
        const span = (Date.parse(period.windowEnd) - Date.parse(period.windowStart)) / 1000;
        if (span > 0) {
          row.resetsAt = period.windowEnd;
          row.span = span;
        }
      }
      windows.push(row);
    }
  }
  return windows;
}

export function planNames(plans: Plan[]) {
  const occurrences = new Map<string, number>();
  return plans.map(({ name }) => {
    const occurrence = (occurrences.get(name) ?? 0) + 1;
    occurrences.set(name, occurrence);
    return occurrence === 1 ? name : `${name} (${occurrence})`;
  });
}

/** Magpie 对任一窗口的 credits 都会按整个账号处理。只让可无歧义表达的耗尽状态参与选路。 */
export function mapQuotaToUsage(quota: Quota, now: number, aliases = new Map<string, string>()) {
  const { plans, availability, balance } = quota;
  const value = parseMicro(balance.remainingMicro);
  const single = plans.length === 1 ? plans[0] : undefined;
  const windows: UsageWindow[] = [];
  const age = now - Date.parse(quota.asOf);
  const fresh = age >= -30000 && age < 60000 && availability.length > 0;
  if (!plans.length) {
    const state = value > 0n ? 'balance' : 'exhausted';
    windows.push({
      name: '余额',
      balance: amount(value),
      balanceText: formatCny(value),
      unit: 'CNY',
      aside: !fresh || !availability.every((a) => a.state === state),
    });
  }
  const names = planNames(plans);
  for (const [index, plan] of plans.entries()) {
    windows.push(...planWindows(plan, single ? '' : names[index] + ' · ', aliases));
  }
  const only = windows[0];
  if (
    fresh &&
    single?.coversAllVisibleModels &&
    single.overflow === 'block' &&
    single.periods.length === 1 &&
    windows.length === 1 &&
    only?.used === 100 &&
    only.resetsAt &&
    Date.parse(only.resetsAt) > now &&
    (!single.endsAt || Date.parse(single.endsAt) >= Date.parse(only.resetsAt)) &&
    availability.every((a) => a.state === 'exhausted')
  ) {
    only.aside = false;
  }
  const expiry = balance.soonestExpiry;
  if (expiry && value > 0n && Date.parse(expiry.expiresAt) > now) {
    const net = parseMicro(expiry.remainingMicro);
    if (net > 0n) {
      const runsOut = amount(net);
      windows.push({
        name: '即将过期划拨',
        aside: true,
        balance: runsOut,
        balanceText: formatCny(net),
        unit: 'CNY',
        runsOutAt: expiry.expiresAt,
        runsOut,
      });
    }
  }
  return {
    windows,
    ...(plans.length && {
      balance: formatCny(value),
      plan: single?.name ?? `${plans[0]!.name} +${plans.length - 1}`,
    }),
    ...(single?.endsAt && { until: single.endsAt }),
  };
}
