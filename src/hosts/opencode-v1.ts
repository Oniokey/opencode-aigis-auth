import type { Hooks } from '@opencode-ai/plugin';
import type { ProviderConfig } from '@opencode-ai/sdk';
import { loginOf } from '../client/auth.js';
import { discover } from '../client/catalog.js';
import { GatewayError } from '../client/http.js';
import { modalities, variants, type Model } from '../shared/protocols.js';
import { inferenceFetch, normalizeBaseUrl, validateAddress } from '../shared/url.js';

function configModel(model: Model, root: string) {
  const { meta, primary } = model;
  return {
    name: model.displayName,
    provider: { npm: primary.npm, api: root + primary.suffix },
    tool_call: meta?.toolCall ?? false,
    reasoning: meta?.reasoning ?? false,
    temperature: meta?.temperature ?? false,
    attachment: meta?.attachment ?? false,
    limit: { context: meta?.contextSize ?? 0, output: meta?.outputSize ?? 0 },
    modalities: {
      input: modalities.filter((kind) => (meta ? meta.inputModalities.includes(kind) : kind === 'text')),
      output: modalities.filter((kind) => (meta ? meta.outputModalities.includes(kind) : kind === 'text')),
    },
    variants: variants(model),
  };
}

export function createOpenCodeV1Hooks(): Hooks {
  let configured = false;
  const hooks: Hooks = {
    auth: {
      provider: 'aigis',
      methods: [
        {
          type: 'api',
          label: 'Aigis API Key',
          prompts: [{ type: 'text', key: 'baseUrl', message: 'Aigis 网关地址', validate: validateAddress }],
        },
      ],
      async loader(getAuth) {
        if (configured) return {};
        const auth = await getAuth();
        const login = loginOf(auth?.type === 'api' ? auth : undefined);
        return { apiKey: login.key, baseURL: login.baseUrl + '/v1', fetch: inferenceFetch(login, false) };
      },
    },
    async config(config) {
      // 1.19.6 在合并自定义 provider 之前就跳过了它的 provider.models。
      config.provider ??= {};
      config.provider.aigis ??= { name: '神盾 Aigis', models: {} };
      const provider: ProviderConfig = config.provider.aigis;
      const options = provider.options;
      if (!options || (!('baseURL' in options) && !('apiKey' in options))) return;
      configured = true;
      // 宿主记录 config 错误后仍会接着加载。凭据不完整时阻止 SDK 使用默认域名。
      options.fetch = async () => {
        throw new GatewayError('请检查 AIG_BASE_URL 和 AIG_API_KEY');
      };
      if (!options.baseURL || !options.apiKey?.trim())
        throw new GatewayError('请同时配置 AIG_BASE_URL 和 AIG_API_KEY');
      const login = { baseUrl: normalizeBaseUrl(options.baseURL), key: options.apiKey.trim() };
      options.fetch = inferenceFetch(login, false);
      const models = await discover(login);
      const entries = models.map((model) => [model.id, configModel(model, login.baseUrl)] as const);
      provider.models = { ...Object.fromEntries(entries), ...provider.models };
      // 仅在内存中采用逐模型 URL，防止全局 baseURL 覆盖 Gemini 路径。
      delete options.baseURL;
    },
  };
  return hooks;
}
