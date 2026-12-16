import type { Integration, Model, Plugin, Provider } from '@opencode/plugin';
import { discover } from '../client/catalog.js';
import { GatewayError } from '../client/http.js';
import { variants, type Model as Discovered } from '../shared/protocols.js';
import { authHeaders, normalizeBaseUrl, requestTarget } from '../shared/url.js';

const providerID = 'aigis' as Provider.ID;
const integrationID = 'aigis' as Integration.ID;
const info: Provider.Info = {
  id: providerID,
  integrationID,
  name: '神盾 Aigis',
  activation: 'auto',
  package: '@opencode/ai/providers/openai-compatible',
};

export function nativeModel(model: Discovered, baseUrl: string): Model.Info {
  const id = model.id as Model.ID;
  const { primary, meta } = model;
  return {
    id,
    modelID: id,
    providerID,
    name: model.displayName,
    package: '@opencode/ai/providers/' + primary.native,
    settings: { baseURL: baseUrl + primary.suffix },
    status: 'active',
    enabled: true,
    cost: [],
    time: { released: 0 },
    limit: { context: meta?.contextSize ?? 0, output: meta?.outputSize ?? 0 },
    capabilities: {
      tools: meta?.toolCall ?? false,
      input: meta?.inputModalities ?? ['text'],
      output: meta?.outputModalities ?? ['text'],
      ...(meta && { temperature: meta.temperature }),
    },
    variants: Object.entries(variants(model)).map(([name, settings]) => ({
      id: name as Model.VariantID,
      settings,
    })),
  };
}

type Connection = NonNullable<Awaited<ReturnType<Plugin.Context['integration']['connection']['active']>>>;

export async function setupOpenCodeV2(ctx: Plugin.Context) {
  await ctx.integration.transform((editor) => {
    editor.update(integrationID, (item) => {
      item.name = info.name;
    });
    editor.method.update({
      integrationID,
      method: {
        type: 'key',
        label: 'Aigis API Key',
        form: [{ type: 'string', key: 'baseUrl', title: 'Aigis 网关地址', format: 'uri', required: true }],
      },
    });
  });
  const lifetime = new AbortController();
  let pending: AbortController | undefined;
  let catalog: { sourceConnection: Connection; models: Model.Info[]; baseUrl: string } | undefined;
  const connections = ctx.integration.connection;

  async function refresh() {
    pending?.abort();
    pending = new AbortController();
    const { signal } = pending;
    catalog = undefined;
    const sourceConnection = await connections.active(integrationID);
    if (!sourceConnection || signal.aborted) return;
    const value = await connections.resolve(sourceConnection);
    if (value?.type !== 'key' || typeof value.metadata?.baseUrl !== 'string' || signal.aborted) return;
    try {
      const baseUrl = normalizeBaseUrl(value.metadata.baseUrl);
      const entries = await discover({ baseUrl, key: value.key }, signal);
      if (signal.aborted) return;
      catalog = { sourceConnection, baseUrl, models: entries.map((entry) => nativeModel(entry, baseUrl)) };
      await connections.status({ integrationID, connection: sourceConnection, status: undefined });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GatewayError && error.signIn === 'expired') {
        await connections.status({
          integrationID,
          connection: sourceConnection,
          status: { status: 'needs_auth', message: error.message },
        });
      } else {
        console.warn(error instanceof GatewayError ? error.message : 'Aigis 地址无效或目录暂不可用');
      }
    }
  }

  await ctx.session.hook(
    'http.request',
    async (event) => {
      const current = catalog;
      if (!current) throw new Error('请重新登录 Aigis');
      const value = await connections.resolve(current.sourceConnection);
      if (
        value?.type !== 'key' ||
        typeof value.metadata?.baseUrl !== 'string' ||
        current !== catalog ||
        normalizeBaseUrl(value.metadata.baseUrl) !== current.baseUrl
      ) {
        throw new Error('Aigis 连接已变更');
      }
      const { url, header } = requestTarget(current.baseUrl, event.request.url);
      const headers = authHeaders(event.request.headers, header, value.key);
      event.request = new Request(url, {
        method: event.request.method,
        headers,
        body: event.request.body,
        signal: event.request.signal,
        redirect: 'error',
        duplex: 'half',
      } as RequestInit);
    },
    { providerID },
  );

  let registered = false;
  async function watch() {
    for await (const event of ctx.event.subscribe({
      types: ['credential.updated', 'credential.switched'],
      signal: lifetime.signal,
    })) {
      if (lifetime.signal.aborted) break;
      if (event.type === 'credential.switched' && event.data.integrationID !== integrationID) continue;
      // 新事件可以立即取消旧连接的目录请求。
      void refresh()
        .then(() => {
          if (registered && !lifetime.signal.aborted) return ctx.provider.reload();
        })
        .catch(() => {
          if (!lifetime.signal.aborted) console.warn('Aigis 模型刷新失败');
        });
    }
  }
  function stop() {
    lifetime.abort();
    pending?.abort();
    catalog = undefined;
  }

  // 首次拉取期间也可能切换账号。先监听变更，再把最新结果交给同步 transform。
  void watch().catch(() => {
    if (!lifetime.signal.aborted) console.warn('Aigis 连接监听已中断');
  });
  try {
    await refresh();
    registered = true;
    await ctx.provider.transform((editor) => {
      if (catalog) editor.add({ info, models: catalog.models, sourceConnection: catalog.sourceConnection });
    });
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
