import type { Component } from 'svelte';
import CrmNextOffers from '$lib/components/crm/CrmNextOffers.svelte';
import { posFacts } from '$lib/modules/pos/facts';
import type { ModuleContributionId, ModuleSlotId } from '$lib/modules/sdk';

const [offers] = posFacts.contributions;

// The UI imports declarations, never the reverse. Server availability and
// the POS endpoint have no dependency on this component map.
export const moduleSlotRenderers = {
  [offers.slot]: { [offers.id]: CrmNextOffers },
} satisfies Partial<
  Record<ModuleSlotId, Partial<Record<ModuleContributionId, Component<{ contactId: string }>>>>
>;
