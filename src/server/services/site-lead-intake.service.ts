import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { sqlStateOf } from '$server/auth/active-operator-principal';
import { getCoreDb } from '$server/db/pg-client';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { crmActivities, crmContactIdentities, crmContacts } from '$server/db/pg-crm-schema';
import { parties } from '$server/db/pg-party-schema';
import { bustCrmList } from './crm-contacts.service';
import { upsertNotification } from './inbox/inbox.service';

const source = 'site_contact_form';
class EmailAlreadyClaimed extends Error {}

interface SiteLead {
  name: string;
  email: string;
  phone: string;
  company: string;
  message: string;
}

async function findByEmail(tx: CoreTx, orgId: string, email: string) {
  const [match] = await tx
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
    .orderBy(asc(crmContacts.createdAt), asc(crmContacts.id))
    .limit(1)
    .for('share', { of: crmContacts });
  return match?.id;
}

function phoneDigits(value: string): string | null {
  const compact = value.normalize('NFKC').replace(/[\s\p{Dash_Punctuation}\p{Cf}().]/gu, '');
  return /^\+?[0-9]{7,15}$/.test(compact) ? compact.replace(/^\+/, '') : null;
}

async function createContact(tx: CoreTx, orgId: string, lead: SiteLead, phone: string | null) {
  return tx.transaction(async (savepoint) => {
    const [contact] = await savepoint
      .insert(crmContacts)
      .values({
        orgId,
        displayName: lead.name,
        source,
        customFields: {
          email: lead.email,
          ...(phone ? { telefono: phone } : {}),
          ...(lead.company ? { company: lead.company } : {}),
        },
      })
      .returning({ id: crmContacts.id });
    // A deleted record keeps its history. Only its email reservation may move.
    // A live owner wins a competing claim and this savepoint discards the candidate.
    const [claimed] = await savepoint
      .insert(crmContactIdentities)
      .values({ orgId, contactId: contact.id, channel: 'email', externalId: lead.email })
      .onConflictDoUpdate({
        target: [
          crmContactIdentities.orgId,
          crmContactIdentities.channel,
          crmContactIdentities.externalId,
        ],
        set: { contactId: contact.id, handle: null },
        setWhere: sql`exists (
          select 1 from crm_contacts c
          where c.org_id = ${orgId} and c.id = ${crmContactIdentities.contactId}
            and c.deleted_at is not null
          for share
        )`,
      })
      .returning({ id: crmContactIdentities.id });
    if (!claimed) throw new EmailAlreadyClaimed();
    return contact.id;
  });
}

/** Accept a website submission for the organization configured by the Hub operator. */
export async function saveSiteLead(orgId: string, lead: SiteLead): Promise<string | null> {
  const db = getCoreDb();
  // Validate the configured organization before opening a CRM transaction.
  const [org] = await db.execute(sql`
    select id from organizations where id = ${orgId}::uuid and status = 'active'
  `);
  if (!org) return null;

  const ctx = { db, tenantId: orgId };
  const phone = phoneDigits(lead.phone);
  const { created, contactId, activityId } = await withOrgCore(ctx, async (tx) => {
    let contactId = await findByEmail(tx, orgId, lead.email);
    let created = false;
    if (!contactId) {
      try {
        contactId = await createContact(tx, orgId, lead, phone);
        created = true;
      } catch (err) {
        if (!(err instanceof EmailAlreadyClaimed)) throw err;
        contactId = await findByEmail(tx, orgId, lead.email);
        if (!contactId) throw err;
      }
    }

    const label = 'Envío del formulario de contacto del sitio web (sin verificar)';
    const submittedName = created ? '' : `Nombre enviado: ${lead.name}`;
    const submittedPhone =
      lead.phone && (!created || !phone) ? `Teléfono enviado: ${lead.phone}` : '';
    const submittedCompany = !created && lead.company ? `Empresa enviada: ${lead.company}` : '';
    const [activity] = await tx
      .insert(crmActivities)
      .values({
        orgId,
        contactId,
        kind: 'note',
        body: [label, lead.message, submittedName, submittedPhone, submittedCompany]
          .filter(Boolean)
          .join('\n\n'),
        data: { source },
      })
      .returning({ id: crmActivities.id });
    return { created, contactId, activityId: activity.id };
  });

  // The submission has committed. A cache failure must not cause a false failure.
  if (created) await bustCrmList(orgId).catch(() => {});
  try {
    await upsertNotification(ctx, {
      scope: 'role',
      orgId,
      capability: 'crm:manage',
      kind: 'crm.site_contact_form',
      title: 'Nuevo envío del formulario de contacto',
      href: `/crm/${contactId}`,
      subjectType: 'crm_contact',
      subjectId: contactId,
      dedupeKey: `site-contact-form:${activityId}`,
    });
  } catch (error) {
    console.warn(
      '[lead-intake] could not notify about website submission',
      sqlStateOf(error) ?? 'unknown',
    );
  }
  return activityId;
}

/** Resolve only a recent website submission in the link's own organization. */
export async function siteLeadBookingContact(ctx: CoreCtx, bookingRef: string) {
  const [contact] = await withOrgCore(ctx, (tx) =>
    tx
      .select({
        id: crmContacts.id,
        displayName: crmContacts.displayName,
        email: sql<string | null>`coalesce(
          nullif(btrim(${crmContacts.customFields}->>'email'), ''),
          nullif(btrim(${crmContacts.customFields}->>'correo'), ''),
          nullif(btrim(${parties.email}), ''),
          (select nullif(btrim(i.external_id), '') from ${crmContactIdentities} i
            where i.org_id = ${ctx.tenantId} and i.contact_id = ${crmContacts.id}
              and i.channel = 'email'
            order by i.created_at, i.id limit 1)
        )`,
        phone: sql<string | null>`coalesce(
          nullif(btrim(${crmContacts.customFields}->>'telefono'), ''),
          nullif(btrim(${crmContacts.customFields}->>'phone'), ''),
          (select nullif(regexp_replace(split_part(i.external_id, '@', 1), '[^0-9]', '', 'g'), '')
            from ${crmContactIdentities} i
            where i.org_id = ${ctx.tenantId} and i.contact_id = ${crmContacts.id}
              and i.channel = 'whatsapp' and i.external_id not like '%@lid'
            order by i.created_at, i.id limit 1),
          nullif(btrim(${parties.phone9}), '')
        )`,
      })
      .from(crmActivities)
      .innerJoin(
        crmContacts,
        and(eq(crmContacts.id, crmActivities.contactId), eq(crmContacts.orgId, ctx.tenantId)),
      )
      .leftJoin(parties, and(eq(parties.id, crmContacts.partyId), eq(parties.orgId, ctx.tenantId)))
      .where(
        and(
          eq(crmActivities.orgId, ctx.tenantId),
          eq(crmActivities.id, bookingRef),
          eq(crmActivities.kind, 'note'),
          sql`${crmActivities.data}->>'source' = ${source}`,
          gt(crmActivities.createdAt, new Date(Date.now() - 30 * 60_000)),
          isNull(crmContacts.deletedAt),
        ),
      )
      .limit(1),
  );
  return contact ?? null;
}
