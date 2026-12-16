import { createHash } from 'node:crypto';
import { loginOf } from '../client/auth.js';
import { readQuota } from '../client/quota.js';
import { useResetCard } from '../client/reset-cards.js';
import type { ApiAuth, Login, Quota, ResetCard, ResetPeriod } from '../shared/contracts.js';
import { planNames, type UsageWindow } from './windows.js';

const zhPeriods = { '5h': '5 小时', daily: '每日', weekly: '每周', monthly: '每月' };
const enPeriods = { '5h': '5h', daily: 'daily', weekly: 'weekly', monthly: 'monthly' };
const more = { id: 'more_cards', label: 'More reset cards', labels: { zh: '更多重置卡' } };
const changed = '账号、重置卡或窗口已变化，请刷新后重新选择';

export interface CardAction {
  id: string;
  label: string;
  labels: { zh: string };
  confirm?: string;
  confirms?: { zh: string };
}

function describe(periods: ResetPeriod[], zh: boolean) {
  return periods.map((p) => (zh ? zhPeriods[p] : enPeriods[p])).join(zh ? '、' : ', ');
}

function clock(iso: string) {
  return new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC+8';
}

function shorten(name: string, max: number) {
  return name.length <= max ? name : name.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function button(login: Login, quota: Quota, card: ResetCard, name: string) {
  const plan = quota.plans[card.planIndex]!;
  const id =
    'use_' +
    createHash('sha256')
      .update(JSON.stringify([login.baseUrl, quota.identity.keyId, card.cardId, card.version]))
      .digest('hex')
      .slice(0, 32);
  const title = (zh: boolean) => {
    const type =
      card.type === 'full'
        ? zh
          ? '完全重置'
          : 'Full reset'
        : (zh ? '重置 ' : 'Reset ') + describe(card.appliedPeriods, zh);
    const prefix = '#' + card.cardId + ' · ' + type;
    return shorten(prefix + ' · ' + name, 40);
  };
  const start = clock(plan.startsAt!);
  const expiry = card.expiresAt ? clock(card.expiresAt) : null;
  const skipped = card.skippedPeriods;
  const rolling = card.appliedPeriods.includes('5h');
  const confirm = [
    `Use #${card.cardId} for ${name} (from ${start}, card ${expiry ? 'expires ' + expiry : 'never expires'})?`,
    `Reset ${describe(card.appliedPeriods, false)}.`,
    skipped.length && `Skipped: ${describe(skipped, false)}.`,
    rolling && 'The 5h window restarts now.',
    'Affects all keys on this subscription. This cannot be undone.',
  ]
    .filter(Boolean)
    .join(' ');
  const question = [
    `使用 #${card.cardId} 重置「${name}」（订阅始于 ${start}）的${describe(card.appliedPeriods, true)}额度？`,
    expiry ? `卡片到期时间为 ${expiry}。` : '卡片长期有效。',
    skipped.length && `已移除的${describe(skipped, true)}周期将跳过。`,
    rolling && '5 小时窗口从现在起重新计算。',
    '影响同一订阅下的所有 Key，使用后无法撤回。',
  ]
    .filter(Boolean)
    .join('');
  if (!name || confirm.length > 300 || question.length > 300) return undefined;
  return { id, label: title(false), labels: { zh: title(true) }, confirm, confirms: { zh: question } };
}

/** 宿主只有四个按钮。动作绑定版本和卡号，重新排序或宿主重启都不会让旧按钮指向其他卡。 */
function choices(login: Login, quota: Quota, enabled: boolean) {
  const names = planNames(quota.plans);
  const rows = (quota.resetCards?.items ?? []).map((card) => {
    const name = names[card.planIndex]!.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
    const action = enabled && card.canUse ? button(login, quota, card, name) : undefined;
    return { card, name, action };
  });
  const available = rows.filter((row) => row.action);
  const overflow = (quota.resetCards?.count ?? 0) > 4 || available.length < rows.length;
  const selected = available.slice(0, overflow ? 3 : 4);
  return { rows, selected, overflow };
}

function expiryOf(card: ResetCard) {
  const window =
    card.type === 'window' && card.appliedPeriods.length === 1 ? card.appliedPeriods[0] : undefined;
  return {
    ...(card.expiresAt && { until: card.expiresAt }),
    ...(window === '5h' && { window: 'fiveHour' }),
    ...(window === 'weekly' && { window: 'weekly' }),
  };
}

export function resetUsage(login: Login, quota: Quota, enabled: boolean, windows: UsageWindow[]) {
  const cards = quota.resetCards;
  if (!cards?.count) return {};
  const { count, items } = cards;
  const { rows, selected, overflow } = choices(login, quota, enabled);
  const other = rows.filter((row) => !selected.includes(row));
  for (const { card, name } of other.slice(0, 3)) {
    const type = card.type === 'full' ? '完全重置' : describe(card.appliedPeriods, true);
    windows.push({
      name: '重置卡 #' + card.cardId,
      aside: true,
      display: [
        shorten(name, 40),
        type,
        card.expiresAt ? clock(card.expiresAt) + ' 到期' : '长期有效',
        !card.canUse && '仅查看',
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  const remaining = count - selected.length - 3;
  if (remaining > 0) windows.push({ name: '更多重置卡', aside: true, display: '另有 ' + remaining + ' 张' });
  const until = items.find((c) => c.expiresAt)?.expiresAt;
  const resets = {
    count,
    ...(until && { until }),
    ...(items.length === count && { each: items.map(expiryOf) }),
  };
  if (!enabled) return { resets };
  const actions: CardAction[] = [...selected.map((row) => row.action!), ...(overflow ? [more] : [])];
  return { resets, actions };
}

export function createCardAction() {
  const pending = new Set<string>();
  return async (
    getAuth: () => Promise<ApiAuth | undefined>,
    _provider: unknown,
    options: { id: string; signal?: AbortSignal },
  ) => {
    const { id, signal } = options;
    if (id === more.id)
      return {
        message:
          'Open Wallet → Reset cards in the Aigis portal. For service accounts, contact your administrator.',
        messages: { zh: '请登录 Aigis 门户，在「钱包 → 额度重置卡」按卡号选择。服务主体请联系管理员代用。' },
      };
    if (!/^use_[0-9a-f]{32}$/.test(id)) throw new Error(changed);
    if (pending.has(id)) throw new Error('正在使用这张卡，请稍候');
    pending.add(id);
    try {
      const login = loginOf(await getAuth());
      const quota = await readQuota(login, signal, true);
      const matches = choices(login, quota, true).selected.filter((row) => row.action?.id === id);
      const current = loginOf(await getAuth());
      if (matches.length !== 1 || current.baseUrl !== login.baseUrl || current.key !== login.key)
        throw new Error(changed);
      const { card, name } = matches[0]!;
      await useResetCard(login, card, signal);
      return {
        message: `#${card.cardId} used. Reset ${name} (${describe(card.appliedPeriods, false)}).`,
        messages: {
          zh: `已使用 #${card.cardId}，已重置「${name}」的${describe(card.appliedPeriods, true)}额度。`,
        },
      };
    } finally {
      pending.delete(id);
    }
  };
}
