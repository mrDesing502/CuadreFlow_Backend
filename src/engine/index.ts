/** Motor de matching puro (03). Sin I/O: lo usan el worker `match`, `npm run bench` y `npm run accuracy`. */
export { runEngine, runEngineAll } from './engine.js';
export { parseCardInfo } from './cardInfo.js';
export { DEFAULT_ENGINE_SETTINGS, mergeEngineSettings, type EngineSettings, type EngineSettingsOverrides } from './settings.js';
export { jaro, jaroWinkler, tokenSet, fuzzyRef } from './text/similarity.js';
export { boundedSubsetSum } from './subsetSum.js';
export { matchKey } from './context.js';
export * from './types.js';
