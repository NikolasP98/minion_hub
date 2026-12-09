import { sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { readPosNextOffers, type NextOffers } from './pos-next-offers.service';
export { rankOffers, type OfferSuggestion, type NextOffers } from './pos-next-offers.service';

export async function getNextOffers(ctx: CoreCtx, contactId: string): Promise<NextOffers> {
  return withOrgCore(ctx, async (tx) => {
    const [contact] = (await tx.execute(
      sql`select party_id::text as party_id from crm_contacts
          where id = ${contactId} and org_id = current_setting('app.current_org_id', true)`,
    )) as unknown as Array<{ party_id: string | null }>;
    const partyId = contact?.party_id ?? null;
    return readPosNextOffers(tx, { id: contactId, partyId });
  });
}
