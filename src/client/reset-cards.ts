import {
  record,
  strings,
  type Login,
  type Quota,
  type ResetCard,
  type ResetCards,
} from '../shared/contracts.js';

const periods = new Set(['5h', 'daily', 'weekly', 'monthly']);

function validPeriods(value: unknown): value is string[] {
  return strings(value) && value.length === new Set(value).size && value.every((p) => periods.has(p));
}

/** 单独校验可选扩展。旧网关或扩展不可信时，余额与套餐仍可显示。 */
export function validResetCards(value: unknown, quota: Quota): value is ResetCards {
  if (!record(value) || (value.access !== 'read' && value.access !== 'use')) return false;
  if (typeof value.count !== 'number' || !Number.isSafeInteger(value.count) || value.count < 0) return false;
  if (!Array.isArray(value.items) || value.items.length !== Math.min(value.count, 50)) return false;
  const seen = new Set<number>();
  for (const card of value.items) {
    if (!record(card) || (card.type !== 'full' && card.type !== 'window')) return false;
    const { cardId, planIndex, canUse, appliedPeriods, skippedPeriods, expiresAt, version } = card;
    if (typeof cardId !== 'number' || !Number.isSafeInteger(cardId) || cardId <= 0 || seen.has(cardId))
      return false;
    seen.add(cardId);
    if (typeof planIndex !== 'number' || !Number.isSafeInteger(planIndex)) return false;
    const plan = quota.plans[planIndex];
    if (!plan || !plan.startsAt || !Number.isFinite(Date.parse(plan.startsAt))) return false;
    if (typeof canUse !== 'boolean') return false;
    if (canUse) {
      if (value.access !== 'use' || typeof version !== 'string' || !/^[a-f0-9]{32}$/.test(version))
        return false;
    } else if (version !== undefined) return false;
    if (
      expiresAt !== null &&
      !(typeof expiresAt === 'string' && Date.parse(expiresAt) > Date.parse(quota.asOf))
    )
      return false;
    if (!validPeriods(appliedPeriods) || !appliedPeriods.length || !validPeriods(skippedPeriods))
      return false;
    const configured = new Set(plan.periods.map((p) => p.period));
    if (appliedPeriods.some((p) => !configured.has(p)) || skippedPeriods.some((p) => configured.has(p)))
      return false;
    if (card.type === 'full' && (skippedPeriods.length || appliedPeriods.length !== configured.size))
      return false;
  }
  return true;
}

function rejection(response: Response) {
  const code = response.headers.get('x-aig-error');
  switch (response.status) {
    case 400:
      return '重置卡请求无效，请刷新后重新选择';
    case 401:
      return '请检查 Aigis 登录状态';
    case 403:
      return code === 'ip_denied' ? '来源 IP 不在白名单' : '当前 Key 无权使用这张卡，请检查权限和模型范围';
    case 404:
      return '找不到这张重置卡，请刷新用量';
    case 409:
      if (code === 'quota_reset_card_used') return '这张卡已使用，请刷新用量';
      if (code === 'quota_reset_card_revoked') return '这张卡已撤销，请刷新用量';
      if (code === 'quota_reset_card_expired') return '这张卡已过期，请刷新用量';
      return '重置卡、订阅或窗口已变化，请刷新后重新选择';
    case 429:
      return '请求过于频繁，请稍后刷新用量';
  }
}

function matches(result: unknown, card: ResetCard) {
  return (
    record(result) &&
    result.cardId === card.cardId &&
    typeof result.appliedAt === 'string' &&
    Number.isFinite(Date.parse(result.appliedAt)) &&
    JSON.stringify(result.appliedPeriods) === JSON.stringify(card.appliedPeriods) &&
    JSON.stringify(result.skippedPeriods) === JSON.stringify(card.skippedPeriods)
  );
}

/** POST 最多一次。服务端可能已经提交，超时、断开或响应异常均不能推断成未核销。 */
export async function useResetCard(login: Login, card: ResetCard, signal?: AbortSignal) {
  if (!card.canUse || !card.version) throw new Error('当前 Key 无权使用这张卡');
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(8000);
  const unknown = '重置卡使用结果待确认，请先刷新用量并核对卡片';
  let response: Response;
  try {
    response = await fetch(login.baseUrl + '/v1/quota/reset-cards/' + card.cardId + '/use', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + login.key, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: card.version }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new Error(unknown);
  }
  const id = response.headers.get('x-request-id');
  const suffix = id && /^req_[\w-]{1,64}$/.test(id) ? ' · ' + id : '';
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error((rejection(response) ?? unknown) + suffix);
  }
  if (!matches(await response.json().catch(() => null), card)) throw new Error(unknown + suffix);
}
