import { record, strings, type Login, type Period, type Plan, type Quota } from '../shared/contracts.js';
import { parseMicro } from '../shared/money.js';
import { GatewayError, getJson } from './http.js';
import { validResetCards } from './reset-cards.js';

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPeriod(period: unknown): period is Period {
  if (!record(period) || typeof period.period !== 'string') return false;
  const { limits, used, budgetUsedPct: pct, windowStart: start, windowEnd: end } = period;
  if (
    !record(limits) ||
    !record(used) ||
    !record(used.sharesUsed) ||
    !count(used.tokens) ||
    !count(used.requests)
  )
    return false;
  if (
    !(start === null && end === null) &&
    !(timestamp(start) && timestamp(end) && Date.parse(start) < Date.parse(end))
  )
    return false;
  if (limits.budget_micro !== undefined) {
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return false;
    if (limits.budget_micro !== null) parseMicro(limits.budget_micro);
  } else if (pct !== null) return false;
  if (used.budgetUsedMicro !== null) parseMicro(used.budgetUsedMicro);
  if (limits.shares !== undefined && !record(limits.shares)) return false;
  return (
    [limits.tokens, limits.requests, ...Object.values(limits.shares ?? {})].every(
      (n) => n === undefined || (count(n) && n > 0),
    ) && Object.values(used.sharesUsed).every(count)
  );
}

function isPlan(value: unknown): value is Plan {
  return (
    record(value) &&
    typeof value.name === 'string' &&
    strings(value.allowedModels) &&
    typeof value.coversAllVisibleModels === 'boolean' &&
    (value.endsAt === null || timestamp(value.endsAt)) &&
    (value.quotaDisplay === 'amount' || value.quotaDisplay === 'percent') &&
    (value.overflow === 'block' || value.overflow === 'balance') &&
    Array.isArray(value.periods) &&
    value.periods.every(isPeriod)
  );
}

function isQuota(value: unknown): value is Quota {
  if (
    !record(value) ||
    value.currency !== 'CNY' ||
    !timestamp(value.asOf) ||
    !record(value.identity) ||
    !count(value.identity.keyId) ||
    typeof value.identity.keyName !== 'string' ||
    !record(value.balance)
  )
    return false;
  parseMicro(value.balance.remainingMicro);
  const expiry = value.balance.soonestExpiry;
  if (expiry !== null) {
    if (!record(expiry) || !timestamp(expiry.expiresAt)) return false;
    parseMicro(expiry.remainingMicro);
  }
  return (
    Array.isArray(value.plans) &&
    value.plans.every(isPlan) &&
    Array.isArray(value.availability) &&
    value.availability.every(
      (item: unknown) =>
        record(item) &&
        typeof item.model === 'string' &&
        typeof item.state === 'string' &&
        ['plan', 'balance', 'temporary', 'exhausted'].includes(item.state),
    )
  );
}

export async function readQuota(login: Login, signal?: AbortSignal, includeCards = false): Promise<Quota> {
  const data = await getJson(login, includeCards ? '/v1/quota?include=reset_cards' : '/v1/quota', signal);
  if (!isQuota(data)) throw new GatewayError('Aigis 额度响应格式无效');
  if (!includeCards || !validResetCards(data.resetCards, data)) delete data.resetCards;
  return data;
}
