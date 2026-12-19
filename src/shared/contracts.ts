/** 独立包的网关契约。test/fixtures 同时由 Aigis HTTP 测试校验。 */
export interface Login {
  baseUrl: string;
  key: string;
}

export interface ApiAuth {
  type: 'api';
  key: string;
  metadata?: Record<string, string>;
}

export interface ModelMeta {
  contextSize: number;
  outputSize: number | null;
  reasoning: boolean;
  toolCall: boolean;
  temperature: boolean;
  attachment: boolean;
  inputModalities: string[];
  outputModalities: string[];
  supportEfforts: string[];
  defaultEffort: string | null;
}

export interface CatalogModel {
  id: string;
  displayName: string;
  family: string | null;
  nativeProtocols: string[];
  protocols: string[];
  serviceTiers: string[];
  meta: ModelMeta | null;
}

export interface Period {
  period: string;
  windowStart: string | null;
  windowEnd: string | null;
  budgetUsedPct: number | null;
  limits: {
    budget_micro?: string | null;
    tokens?: number;
    requests?: number;
    shares?: Record<string, number>;
  };
  used: {
    budgetUsedMicro: string | null;
    tokens: number;
    requests: number;
    sharesUsed: Record<string, number>;
  };
}

export interface Plan {
  name: string;
  startsAt?: string;
  quotaDisplay: 'amount' | 'percent';
  overflow: 'block' | 'balance';
  endsAt: string | null;
  coversAllVisibleModels: boolean;
  allowedModels: string[];
  periods: Period[];
}

export type ResetPeriod = '5h' | 'daily' | 'weekly' | 'monthly';

export interface ResetCard {
  cardId: number;
  planIndex: number;
  type: 'full' | 'window';
  appliedPeriods: ResetPeriod[];
  skippedPeriods: ResetPeriod[];
  expiresAt: string | null;
  canUse: boolean;
  version?: string;
}

export interface ResetCards {
  access: 'read' | 'use';
  count: number;
  items: ResetCard[];
}

export interface Quota {
  currency: 'CNY';
  asOf: string;
  identity: { keyId: number; keyName: string };
  balance: {
    remainingMicro: string;
    soonestExpiry: { expiresAt: string; remainingMicro: string } | null;
  };
  plans: Plan[];
  resetCards?: ResetCards;
  availability: { model: string; state: 'plan' | 'balance' | 'temporary' | 'exhausted' }[];
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
