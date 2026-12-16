import type { Login } from '../shared/contracts.js';

const expired = new Set(['invalid_key', 'key_disabled', 'key_expired']);

/** 仅用于由网关直接回答的 GET。错误信息不拼接原始响应、认证头或地址。 */
export class GatewayError extends Error {
  readonly signIn: 'expired' | 'kept';
  constructor(
    message: string,
    readonly status = 0,
    readonly code = '',
  ) {
    super(message);
    this.signIn = status === 401 && expired.has(code) ? 'expired' : 'kept';
  }
}

function message(status: number, code: string) {
  if (status === 403) return '访问被拒，请检查来源 IP 白名单';
  if (status === 429) return '查询过于频繁，请稍后重试';
  if (status === 401) {
    if (expired.has(code)) return 'Aigis API Key 无效、已停用或已过期';
    if (code === 'account_disabled' || code === 'user_disabled') return '计费主体或用户已停用';
    return '鉴权失败，请检查网关地址和凭据配置';
  }
  return `Aigis 查询失败（HTTP ${status}）`;
}

export async function getJson(
  login: Login,
  path: '/v1/models' | '/v1/quota' | '/v1/quota?include=reset_cards' | '/v1/agent-config/models',
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(8000);
  try {
    const response = await fetch(login.baseUrl + path, {
      headers: { authorization: 'Bearer ' + login.key },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const code = response.headers.get('x-aig-error') ?? '';
      await response.body?.cancel();
      throw new GatewayError(message(response.status, code), response.status, code);
    }
    return await response.json();
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof GatewayError) throw err;
    throw new GatewayError(timeout.aborted ? 'Aigis 查询超时' : '无法连接 Aigis 或响应格式无效');
  }
}
