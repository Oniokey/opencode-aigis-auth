import type { Login } from './contracts.js';

/** 只在 Magpie 的 chat.headers 和插件 fetch 之间传递。 */
export const GEMINI_ONLY_HEADER = 'x-aigis-gemini-only';

export function normalizeBaseUrl(raw: string): string {
  const url = URL.parse(raw.trim());
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('请填写 HTTP(S) 网关地址，去掉凭据、查询参数和片段');
  }
  return (
    url.origin +
    url.pathname
      .replace(/\/+$/, '')
      .replace(/\/v1(?:beta)?$/i, '')
      .replace(/\/+$/, '')
  );
}

export function validateAddress(value: string): string | undefined {
  try {
    normalizeBaseUrl(value);
  } catch {
    return '请填写有效的网关根地址，如 https://gw.example.com';
  }
}

/** 仅允许当前连接的已知路径。按实际请求分流，支持 Magpie 的 also。 */
export function requestTarget(baseUrl: string, rawUrl: string) {
  const base = new URL(baseUrl);
  const url = new URL(rawUrl);
  const prefix = base.pathname.replace(/\/$/, '');
  if (url.origin !== base.origin || url.username || url.password || !url.pathname.startsWith(prefix + '/')) {
    throw new Error('请求目标与 Aigis 登录地址不匹配');
  }
  const path = url.pathname.slice(prefix.length);
  if (url.searchParams.has('key')) url.searchParams.delete('key');
  let header: 'authorization' | 'x-api-key' | 'x-goog-api-key';
  if (/^\/v1(?:beta)?\/models\/.+:(generateContent|streamGenerateContent|countTokens)$/.test(path)) {
    header = 'x-goog-api-key';
    url.pathname = prefix + path.replace(/^\/v1\//, '/v1beta/');
    if (path.endsWith(':streamGenerateContent') && url.searchParams.get('alt') !== 'sse') {
      url.searchParams.set('alt', 'sse');
    }
  } else if (path === '/v1/messages') {
    header = 'x-api-key';
  } else if (['/v1/chat/completions', '/v1/responses', '/v1/responses/compact'].includes(path)) {
    header = 'authorization';
  } else {
    throw new Error('Aigis 未提供该推理路径');
  }
  return { url, header };
}

export function authHeaders(original: HeadersInit | undefined, header: string, key: string) {
  const headers = new Headers(original);
  for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'proxy-authorization', 'cookie']) {
    headers.delete(name);
  }
  headers.set(header, header === 'authorization' ? 'Bearer ' + key : key);
  return headers;
}

/** SDK 可传字符串、URL 或 Request。以 Request 合并覆盖项，保持 body 和取消信号。 */
export function inferenceFetch(login: Login, magpie: boolean, send = fetch) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const source = input instanceof Request ? new Request(input, init) : undefined;
    const { url, header } = requestTarget(login.baseUrl, source?.url ?? String(input));
    const headers = authHeaders(source?.headers ?? init?.headers, header, login.key);
    if (magpie && headers.get(GEMINI_ONLY_HEADER) === '1' && header !== 'x-goog-api-key') {
      return Response.json(
        { error: { type: 'invalid_request_error', message: 'Gemini 仅支持原生协议，请将 Magpie 模型协议设为「自动」' } },
        { status: 400 },
      );
    }
    headers.delete(GEMINI_ONLY_HEADER);
    const options = {
      ...init,
      ...(source && { method: source.method, body: source.body, signal: source.signal, duplex: 'half' }),
      headers,
      redirect: 'error' as const,
    };
    const res = await send(url, options);
    if (!magpie || (res.status !== 401 && !res.headers.has('x-magpie-sign-in'))) return res;
    // 推理 401 可能来自上游。只有网关自己的只读查询能确认 Key 状态。
    const responseHeaders = new Headers(res.headers);
    responseHeaders.delete('x-magpie-sign-in');
    if (res.status === 401) responseHeaders.set('x-magpie-sign-in', 'kept');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: responseHeaders });
  };
}
