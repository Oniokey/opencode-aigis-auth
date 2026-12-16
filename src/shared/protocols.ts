import type { CatalogModel } from './contracts.js';

const protocols = {
  openai_chat: { npm: '@ai-sdk/openai-compatible', native: 'openai-compatible', suffix: '/v1' },
  openai_responses: { npm: '@ai-sdk/openai', native: 'openai/responses', suffix: '/v1' },
  anthropic_messages: { npm: '@ai-sdk/anthropic', native: 'anthropic', suffix: '/v1' },
  gemini_generate: { npm: '@ai-sdk/google', native: 'google', suffix: '/v1beta' },
};

export type Protocol = keyof typeof protocols;
export type Model = CatalogModel & { primary: (typeof protocols)[Protocol]; also: string[] };

export function knownProtocols(ids: string[]) {
  return [...new Set(ids)]
    .filter((id): id is Protocol => Object.hasOwn(protocols, id))
    .map((id) => protocols[id]);
}

export const modalities = ['text', 'image', 'audio', 'video', 'pdf'] as const;

export function variants(model: Model) {
  // reasoningEffort 只用于已知支持这一参数的 OpenAI 路径。
  const efforts = model.primary.npm.startsWith('@ai-sdk/openai') ? (model.meta?.supportEfforts ?? []) : [];
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]));
}
