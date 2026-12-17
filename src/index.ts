/**
 * 包入口：既是被 dsh 加载的 Cordis 插件（apply / name / inject），
 * 也导出引擎与适配层，便于宿主其它部分或测试直接使用。
 */

export { apply, name, inject, engine } from './plugin.ts';
export type { PluginConfig } from './plugin.ts';
export { Engine } from './core/pipeline.ts';
export { Store } from './core/store.ts';
export { inspect, assertOutbound, isValidCnId, passesLuhn } from './core/privacy.ts';
export { SettingsStore, GROUPS, FIELDS } from './core/settings.ts';
export { retrieve } from './core/retrieval.ts';
export { PersonaStore, validateKernel, SAFETY_INVARIANTS } from './core/persona.ts';
export { AdapterRegistry, type PlatformAdapter, type InboundMessage, type OutboundMessage } from './adapters/base.ts';

import { apply, name, inject } from './plugin.ts';

/** Cordis 惯用默认导出，兼容不同装载器 */
export default { name, inject, apply };
