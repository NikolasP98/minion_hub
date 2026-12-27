import type { BuildChannel } from '$lib/types/host';
import * as m from '$lib/paraglide/messages';

export interface GatewayVersionLabel {
  text: string;
  /** Hover and screen-reader text; it carries the channel the colour shows. */
  title: string;
  /** Painted with the theme's success colour (owner 2026-12-10). */
  dev: boolean;
}

/** Footer label for the connected gateway. Owner 2026-12-10: show the real
 * version, and "instead of showing the "dev" text, then paint the number green
 * using a "success" theme color". The channel is the same one the account
 * menu's Build channel row shows, so the two cannot disagree. The version is
 * opaque (`2026.8.7+63cb76b`). A gateway without MINION_VERSION reports the
 * literal "dev"; that is not a version, so the label says it is unknown. */
export function gatewayVersionLabel(
  version: string | null | undefined,
  channel: BuildChannel | null,
  connected = true,
): GatewayVersionLabel | null {
  const real = version && version !== 'dev' ? version : null;
  if (!real && !channel) return null;
  const text = real ?? m.sidebar_versionUnknown();
  const dev = channel === 'dev';
  return {
    text,
    title: !connected
      ? `${text} (${m.conn_notConnected()})`
      : dev
        ? m.sidebar_gatewayVersionDev({ version: text })
        : channel === 'prd'
          ? m.sidebar_gatewayVersionPrd({ version: text })
          : text,
    dev: connected && dev,
  };
}
