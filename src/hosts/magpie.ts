import { createHash } from 'node:crypto';
import type { Model as LegacyModel } from '@opencode-ai/sdk/v2';
import { loginOf, sameAccount } from '../client/auth.js';
import { discoverCatalog, isGeminiModel, legacyModels } from '../client/catalog.js';
import { GatewayError } from '../client/http.js';
import { readQuota } from '../client/quota.js';
import type { ApiAuth, Login, Quota } from '../shared/contracts.js';
import { variants, type Model } from '../shared/protocols.js';
import { GEMINI_ONLY_HEADER, inferenceFetch, normalizeBaseUrl, validateAddress } from '../shared/url.js';
import { mapQuotaToUsage } from './windows.js';
import { createCardAction, resetUsage } from './reset-cards.js';

interface Options {
  signal?: AbortSignal;
}
type GetAuth = () => Promise<ApiAuth | undefined>;

function kinds(list: string[] = ['text']) {
  return {
    text: list.includes('text'),
    image: list.includes('image'),
    audio: list.includes('audio'),
    video: list.includes('video'),
    pdf: list.includes('pdf'),
  };
}

/** 仅对照过 Codex 0.179.0 的 Astra。要求原生 Responses 和完整的高档位，避免给转换路径或受限目录补档。 */
function supportsCodexModes(model: Model) {
  return (
    model.id === 'gpt-6.3-astra' &&
    model.primary.native === 'openai/responses' &&
    model.nativeProtocols.includes('openai_responses') &&
    model.meta?.reasoning === true &&
    model.meta.supportEfforts.includes('xhigh') &&
    model.meta.supportEfforts.includes('max')
  );
}

function magpieModel(model: Model, login: Login, id: string) {
  const { meta, primary } = model;
  const fixed = variants(model);
  const entry: LegacyModel = {
    id,
    providerID: 'aigis',
    name: model.displayName,
    api: { id: model.id, npm: primary.npm, url: login.baseUrl + primary.suffix },
    ...(model.family && { family: model.family }),
    status: 'active',
    headers: {},
    options: {},
    release_date: '',
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: meta?.contextSize ?? 0, output: meta?.outputSize ?? 0 },
    capabilities: {
      interleaved: false,
      toolcall: meta?.toolCall ?? false,
      reasoning: meta?.reasoning ?? false,
      temperature: meta?.temperature ?? false,
      attachment: meta?.attachment ?? false,
      input: kinds(meta?.inputModalities),
      output: kinds(meta?.outputModalities),
    },
    // Magpie 只读取键名。模式由 Codex 解释，不能作为 SDK 的固定 reasoningEffort 发送。
    variants: supportsCodexModes(model) ? { ...fixed, ultra: {}, persistent: {} } : fixed,
  };
  return {
    ...entry,
    also: model.also,
    serviceTiers: model.serviceTiers,
    ...(meta && { temperature: meta.temperature }),
  };
}

function failure(err: unknown) {
  return err instanceof GatewayError ? err : new GatewayError('Aigis 服务地址或响应格式无效');
}

/** 额度服务暂不可用时，登录仍可能取得目录。用进程内指纹隔离缺少 keyId 的账号。 */
function catalogKey(login: Login, keyId?: string) {
  const identity = keyId || createHash('sha256').update(login.key).digest('hex');
  return JSON.stringify([login.baseUrl, identity]);
}

async function authorize(inputs: Record<string, string>, options?: Options) {
  try {
    const baseUrl = normalizeBaseUrl(inputs.baseUrl ?? '');
    const key = inputs.apiKey?.trim();
    if (!key) throw new GatewayError('请填写 Aigis API Key');
    const signal = options?.signal;
    const login = { baseUrl, key };
    let identity: Quota['identity'] | undefined;
    try {
      identity = (await readQuota(login, signal)).identity;
    } catch (err) {
      signal?.throwIfAborted();
      if (!(err instanceof GatewayError) || !(err.status === 404 || err.status >= 500)) throw err;
      await legacyModels(login, signal);
    }
    const host = new URL(baseUrl).host;
    const address = host + new URL(baseUrl).pathname.replace(/\/$/, '');
    const metadata: Record<string, string> = { baseUrl, host, email: address };
    if (identity) {
      metadata.keyId = String(identity.keyId);
      metadata.keyName = identity.keyName;
      metadata.email = `${identity.keyName || 'Aigis'} · ${address} (#${identity.keyId})`;
    }
    return { type: 'success', key, metadata };
  } catch (err) {
    options?.signal?.throwIfAborted();
    return { type: 'failed', error: failure(err).message };
  }
}

export function createMagpieHooks(cardActions = false, account?: () => unknown) {
  // Magpie 在各账号的 models 完成后只读一次 auth.maxConcurrency，逐账号执行同一默认值。
  const limits = new Map<string, number | undefined>();
  // Magpie 按模型 ID 合并多账号。只有协议组合冲突时才分配独立的宿主名称。
  const catalogs = new Map<string, { models: Model[]; aliases: Map<string, string> }>();
  const pending = new Map<string, AbortController>();
  const signature = (model: Model) =>
    JSON.stringify([model.id, model.primary.npm, model.also, supportsCodexModes(model), model.serviceTiers, model.meta]);
  return {
    // Magpie 的手动协议覆盖优先于模型清单。用请求级标记交给 fetch 校验，无需读取请求体。
    'chat.headers'(
      { model }: { model: Pick<LegacyModel, 'providerID' | 'api' | 'family'> },
      output: { headers: Record<string, string> },
    ) {
      if (model.providerID === 'aigis' && isGeminiModel(model.api.id, model.family)) {
        output.headers[GEMINI_ONLY_HEADER] = '1';
      }
    },
    async config(config: { provider?: Record<string, unknown> }) {
      config.provider ??= {};
      config.provider.aigis = {
        name: '神盾 Aigis',
        npm: '@ai-sdk/openai-compatible',
        models: {},
        passthrough: true,
        // Codex remote_compaction_v2 must reach Aigis so the upstream encrypted item
        // can be returned unchanged. Sealed subagent tasks stay disabled until
        // OAuth session affinity has been verified across the gateway pool.
        compaction: true,
      };
    },
    auth: {
      provider: 'aigis',
      get maxConcurrency() {
        let common: number | undefined;
        for (const limit of limits.values()) {
          if (limit === undefined || (common !== undefined && common !== limit)) return undefined;
          common = limit;
        }
        return common === undefined ? undefined : Math.min(common, 1000);
      },
      same: sameAccount,
      ...(cardActions && { action: createCardAction() }),
      methods: [
        {
          type: 'api',
          label: 'Aigis API Key',
          prompts: [
            {
              type: 'text',
              key: 'baseUrl',
              message: 'Aigis gateway URL',
              messages: { zh: 'Aigis 网关地址', en: 'Aigis gateway URL' },
              validate: validateAddress,
            },
            {
              type: 'password',
              key: 'apiKey',
              message: 'Aigis API Key',
              messages: { zh: '网关 API Key', en: 'Aigis API Key' },
            },
          ],
          authorize,
        },
      ],
      async loader(getAuth: GetAuth) {
        const login = loginOf(await getAuth());
        return { apiKey: login.key, baseURL: login.baseUrl + '/v1', fetch: inferenceFetch(login, true) };
      },
      async usage(getAuth: GetAuth, _provider: unknown, options?: Options) {
        try {
          const auth = await getAuth();
          const login = loginOf(auth);
          const quota = await readQuota(login, options?.signal, true);
          const id = catalogKey(login, auth?.metadata?.keyId);
          const usage = mapQuotaToUsage(quota, Date.now(), catalogs.get(id)?.aliases);
          const cards = resetUsage(login, quota, cardActions, usage.windows);
          return {
            ...usage,
            ...cards,
            user: auth?.metadata?.email,
          };
        } catch (err) {
          options?.signal?.throwIfAborted();
          const error = failure(err);
          return { error: error.message, signIn: error.signIn };
        }
      },
    },
    provider: {
      id: 'aigis',
      async models(_given: unknown, options: Options & { auth?: ApiAuth }) {
        const { auth, signal } = options;
        if (!auth) {
          for (const controller of pending.values()) controller.abort();
          pending.clear();
          limits.clear();
          return {};
        }
        const login = loginOf(auth);
        const key = catalogKey(login, auth.metadata?.keyId);
        // 同一宿主槽位重新登录会替换旧上限；模型与额度仍按网关和 Key 隔离。
        const ref = account?.();
        const slot = typeof ref === 'string' && ref ? ref : key;
        const controller = new AbortController();
        pending.get(slot)?.abort();
        pending.set(slot, controller);
        limits.set(slot, undefined);
        const until = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        let catalog: Awaited<ReturnType<typeof discoverCatalog>>;
        try {
          catalog = await discoverCatalog(login, until, catalogs.get(key)?.models);
          until.throwIfAborted();
        } finally {
          if (pending.get(slot) === controller) pending.delete(slot);
        }
        const { models, maxConcurrency } = catalog;
        // 只与其他账号当前目录比较。本账号改档位、改协议后仍可沿用原始 ID。
        const definitions = new Map<string, string>();
        for (const [owner, other] of catalogs) {
          if (owner === key) continue;
          for (const item of other.models) definitions.set(other.aliases.get(item.id)!, signature(item));
        }
        const aliases = new Map<string, string>();
        const entries = models.map((model) => {
          const spec = signature(model);
          let id = model.id;
          let suffix = 2;
          while (definitions.has(id) && definitions.get(id) !== spec) id = `${model.id}~${suffix++}`;
          definitions.set(id, spec);
          aliases.set(model.id, id);
          return [id, magpieModel(model, login, id)] as const;
        });
        catalogs.set(key, { models, aliases });
        limits.set(slot, maxConcurrency);
        return Object.fromEntries(entries);
      },
    },
  };
}
