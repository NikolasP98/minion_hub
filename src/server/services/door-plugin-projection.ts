import type { DoorRow } from '$lib/doors/types';
import { doorFollowUpKeepsSending } from '$lib/plugins/plugin-off-senders';
import type { CoreCtx } from '$server/auth/core-ctx';
import { resolveOrgPluginState } from './plugin-org.service';

export async function projectDoorFollowUp(ctx: CoreCtx, door: DoorRow): Promise<DoorRow> {
  if (door.kind !== 'form') return door;
  const { off } = await resolveOrgPluginState(ctx);
  if (!off.includes('whatsapp')) return door;
  return {
    ...door,
    followUp: null,
    pluginOffFollowUp: {
      enabled: (door.followUp as { enabled?: unknown } | null)?.enabled === true,
      stillSends: doorFollowUpKeepsSending(door),
    },
  };
}
