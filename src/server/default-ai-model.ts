/**
 * Default model for the hub's CRM, doors and reminder AI features when no
 * per-feature env override is set. One place, because a provider retiring a model
 * (google/gemini-2.5-flash, late 2026-11) otherwise breaks every copied default.
 */
export const DEFAULT_AI_MODEL = 'google/gemini-3.5-flash-lite';
