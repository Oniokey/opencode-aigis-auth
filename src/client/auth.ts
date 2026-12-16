import type { ApiAuth, Login } from '../shared/contracts.js';
import { normalizeBaseUrl } from '../shared/url.js';
import { GatewayError } from './http.js';

export function loginOf(auth: ApiAuth | undefined): Login {
  if (!auth?.metadata?.baseUrl || !auth.key?.trim()) throw new GatewayError('请先填写 Aigis 网关地址和 Key');
  return { baseUrl: normalizeBaseUrl(auth.metadata.baseUrl), key: auth.key.trim() };
}

export function sameAccount(a: ApiAuth, b: ApiAuth): boolean | undefined {
  const left = a.metadata;
  const right = b.metadata;
  if (!left?.baseUrl || !right?.baseUrl) return undefined;
  if (normalizeBaseUrl(left.baseUrl) !== normalizeBaseUrl(right.baseUrl)) return false;
  if (left.keyId && right.keyId) return left.keyId === right.keyId;
  return a.key && b.key ? a.key === b.key : undefined;
}
