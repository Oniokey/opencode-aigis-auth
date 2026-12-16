import type { Plugin } from '@opencode/plugin';
import { createMagpieHooks } from './hosts/magpie.js';
import { createOpenCodeV1Hooks } from './hosts/opencode-v1.js';
import { setupOpenCodeV2 } from './hosts/opencode-v2.js';
import { record } from './shared/contracts.js';

/** 入口声明不引用外部类型，三套宿主实现分别由对应的开发期 SDK 校验。 */
export default {
  id: 'opencode-aigis-auth',
  async server(input: unknown): Promise<object> {
    return record(input) && record(input.magpie)
      ? createMagpieHooks(input.magpie.cardActions === true)
      : createOpenCodeV1Hooks();
  },
  async setup(ctx: unknown): Promise<() => void> {
    return setupOpenCodeV2(ctx as Plugin.Context);
  },
};
