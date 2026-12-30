import { and, eq, isNull, sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { crmActivities, crmContactIdentities, crmContacts } from '$server/db/pg-crm-schema';
import { parties } from '$server/db/pg-party-schema';
import { bustCrmList } from './crm-contacts.service';
import { isUniqueViolation } from './pos/db-errors';

const source = 'site_contact_form';

interface SiteLead {
  name: string;
  email: string;
  phone: string;
  company: string;
  message: string;
}

async function findByEmail(tx: CoreTx, orgId: string, email: string) {
  const matches = await tx
    .select({ id: crmContacts.id })
    .from(crmContacts)
    .leftJoin(parties, and(eq(parties.id, crmContacts.partyId), eq(parties.orgId, orgId)))
    .where(
      and(
        eq(crmContacts.orgId, orgId),
        isNull(crmContacts.deletedAt),
        sql`(
        lower(btrim(${crmContacts.customFields}->>'email')) = ${email}
        or lower(btrim(${crmContacts.customFields}->>'correo')) = ${email}
        or lower(btrim(${parties.email})) = ${email}
        or exists (
          select 1 from crm_contact_identities i
          where i.org_id = ${orgId} and i.contact_id = ${crmContacts.id}
            and i.channel = 'email' and lower(btrim(i.external_id)) = ${email}
        )
      )`,
      ),
    )
    .limit(2);
  if (matches.length > 1) throw new Error('Ambiguous contact email');
  return matches[0]?.id;
}

async function createContact(tx: CoreTx, orgId: string, lead: SiteLead) {
  return tx.transaction(async (savepoint) => {
    const [contact] = await savepoint
      .insert(crmContacts)
      .values({
        orgId,
        displayName: lead.name,
        source,
        customFields: {
          email: lead.email,
          ...(lead.phone ? { phone: lead.phone } : {}),
          ...(lead.company ? { company: lead.company } : {}),
        },
      })
      .returning({ id: crmContacts.id });
    // The unique tenant/email identity serializes competing registrations.
    // A loser rolls back the contact insert with this savepoint.
    await savepoint.insert(crmContactIdentities).values({
      orgId,
      contactId: contact.id,
      channel: 'email',
      externalId: lead.email,
    });
    if (lead.phone) {
      // A supplied phone is a contact field, not proof of a WhatsApp identity.
      // If the phone is already registered, leave that identity where it is.
      await savepoint
        .insert(crmContactIdentities)
        .values({
          orgId,
          contactId: contact.id,
          channel: 'phone',
          externalId: lead.phone,
        })
        .onConflictDoNothing({
          target: [
            crmContactIdentities.orgId,
            crmContactIdentities.channel,
            crmContactIdentities.externalId,
          ],
        });
    }
    return contact.id;
  });
}

/** Accept a website submission for the organization configured by the Hub operator. */
export async function saveSiteLead(orgId: string, lead: SiteLead): Promise<boolean> {
  const db = getCoreDb();
  // Validate the configured organization before opening a CRM transaction.
  const [org] = await db.execute(sql`
    select id from organizations where id = ${orgId}::uuid and status = 'active'
  `);
  if (!org) return false;

  const created = await withOrgCore({ db, tenantId: orgId }, async (tx) => {
    let contactId = await findByEmail(tx, orgId, lead.email);
    let created = false;
    if (!contactId) {
      try {
        contactId = await createContact(tx, orgId, lead);
        created = true;
      } catch (err) {
        const cause = err instanceof Error ? err.cause : undefined;
        if (!isUniqueViolation(err) && !isUniqueViolation(cause)) throw err;
        contactId = await findByEmail(tx, orgId, lead.email);
        if (!contactId) throw err;
      }
    }

    const label = 'Contact form submission from the website (unverified)';
    await tx.insert(crmActivities).values({
      orgId,
      contactId,
      kind: 'note',
      body: lead.message ? `${label}\n\n${lead.message}` : label,
      data: { source },
    });
    return created;
  });

  // The submission has committed. A cache failure must not cause a false failure.
  if (created) await bustCrmList(orgId).catch(() => {});
  return true;
}
