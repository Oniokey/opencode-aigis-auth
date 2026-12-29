import { record, strings, type Login, type ModelMeta } from '../shared/contracts.js';
import { knownProtocols, type Model } from '../shared/protocols.js';
import { GatewayError, getJson } from './http.js';

function isMeta(value: unknown): value is ModelMeta {
  return (
    record(value) &&
    typeof value.contextSize === 'number' &&
    value.contextSize > 0 &&
    (value.outputSize === null || (typeof value.outputSize === 'number' && value.outputSize > 0)) &&
    ['reasoning', 'toolCall', 'temperature', 'attachment'].every((key) => typeof value[key] === 'boolean') &&
    strings(value.inputModalities) &&
    strings(value.outputModalities) &&
    strings(value.supportEfforts)
  );
}

export function isGeminiModel(id: string, family?: string | null) {
  const name = id.split('/').at(-1)?.toLowerCase();
  return family?.toLowerCase() === 'gemini' || name === 'gemini' || name?.startsWith('gemini-') === true;
}

export function parseCatalog(data: unknown): Model[] {
  if (!record(data) || data.object !== 'aigis.model_catalog' || !Array.isArray(data.models)) {
    throw new GatewayError('Aigis 模型目录格式无效');
  }
  const models = new Map<string, Model>();
  for (const item of data.models) {
    if (!record(item) || typeof item.id !== 'string' || !item.id || !strings(item.protocols)) {
      throw new GatewayError('Aigis 模型信息格式无效');
    }
    const family = typeof item.family === 'string' ? item.family : null;
    const nativeProtocols = strings(item.nativeProtocols) ? item.nativeProtocols : [];
    // Magpie 会直通 also 中的协议。Gemini 只公布目录确认可达的原生路径。
    const gemini = isGeminiModel(item.id, family);
    if (gemini && !nativeProtocols.includes('gemini_generate')) continue;
    const protocols = gemini ? item.protocols.filter((id) => id === 'gemini_generate') : item.protocols;
    const [primary, ...rest] = knownProtocols(protocols);
    if (!primary || models.has(item.id)) continue;
    models.set(item.id, {
      id: item.id,
      primary,
      also: rest.map((p) => p.npm),
      nativeProtocols,
      protocols,
      displayName: typeof item.displayName === 'string' ? item.displayName : item.id,
      family,
      serviceTiers: strings(item.serviceTiers) ? item.serviceTiers : [],
      meta: isMeta(item.meta) ? item.meta : null,
    });
  }
  return [...models.values()];
}

export async function legacyModels(login: Login, signal?: AbortSignal) {
  const body = await getJson(login, '/v1/models', signal);
  if (!record(body) || !Array.isArray(body.data)) throw new GatewayError('模型列表格式无效');
  return new Set(
    body.data.map((item: unknown) => {
      if (!record(item) || typeof item.id !== 'string') throw new GatewayError('模型 ID 无效');
      return item.id;
    }),
  );
}

export async function discoverCatalog(login: Login, signal?: AbortSignal, previous: Model[] = []) {
  try {
    const data = await getJson(login, '/v1/agent-config/models', signal);
    const models = parseCatalog(data);
    const limit = record(data) ? data.maxConcurrency : undefined;
    const maxConcurrency =
      typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
    return { models, maxConcurrency };
  } catch (error) {
    if (!(error instanceof GatewayError) || error.status !== 404) throw error;
    const ids = await legacyModels(login, signal);
    if (ids.size && !previous.length)
      throw new GatewayError('请升级 Aigis 以发现模型协议，或使用门户生成的配置');
    return { models: previous.filter((model) => ids.has(model.id)), maxConcurrency: undefined };
  }
}

export async function discover(login: Login, signal?: AbortSignal, previous: Model[] = []): Promise<Model[]> {
  return (await discoverCatalog(login, signal, previous)).models;
}
