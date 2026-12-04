/**
 * Futures module (docs/futures-engine/PLAN.md). Self-contained: nothing outside src/modules/futures imports from it
 * except the route mount and the server's worker start - both behind the FUTURES_* feature flags - so the module can be
 * switched off, or removed, without touching Options.
 *
 * Phase F1 contents: core types, the §10 calculation rulebook, §11 indicators and §13 OI buildup classification.
 * All pure functions - no database, no network, no timers.
 */
export * from "./types/futures.types.js";
export * as core from "./calculations/core.js";
export * as oi from "./calculations/oiBuildup.js";
export * as series from "./indicators/series.js";
export * as volatility from "./indicators/volatility.js";
export * as oscillators from "./indicators/oscillators.js";
export * as trend from "./indicators/trend.js";
export * as volume from "./indicators/volume.js";
