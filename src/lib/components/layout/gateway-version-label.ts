import type { BuildChannel } from '$lib/types/host';

/**
 * Footer label for the connected gateway (owner 2026-12-10: "I need the real
 * version, prefixed with "dev-" if connected to a dev version"). Built from the
 * same active channel the account menu's Build channel row shows, so the two
 * cannot disagree. A gateway without MINION_VERSION reports the literal "dev";
 * that is not a version, so the label falls back to the channel alone.
 */
export function gatewayVersionLabel(
  version: string | null | undefined,
  channel: BuildChannel | null,
): string | null {
  const real = version && version !== 'dev' ? version : null;
  // The version is opaque (e.g. `2026.8.7-dev+63cb76b`); only the prefix is ours.
  if (channel === 'dev') return real?.startsWith('dev') ? real : `dev-${real ?? '?'}`;
  if (real) return real;
  return channel === 'prd' ? 'PRD' : null;
}
