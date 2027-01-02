/**
 * The client list of the appointment journey page: who comes next, then everyone who has nothing
 * booked. Names only: no phone, email or document leaves this read.
 */
import { and, asc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { isDenied, type DatasetDenied } from '$lib/permissions';
import { schedBookings, schedEventTypes } from '$server/db/pg-scheduling-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import {
  groupJourneyClients,
  type JourneyClient,
} from '$lib/components/scheduling/journey/clients';

const PAGE = 40;
/** shortcut: 2000 upcoming services, page the booked half too when an org books further ahead than that. */
const MAX_UPCOMING = 2000;

const upcomingWhere = (orgId: string, from: Date) =>
  and(
    eq(schedBookings.orgId, orgId),
    gte(schedBookings.startTime, from),
    inArray(schedBookings.status, ['pending', 'accepted']),
  );

/** Clients with an appointment from `from` on, soonest first. */
export async function listBookedClients(ctx: CoreCtx, from: Date): Promise<JourneyClient[]> {
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({
        id: schedBookings.id,
        start: schedBookings.startTime,
        service: schedEventTypes.title,
        attendeeName: schedBookings.attendeeName,
        contactId: schedBookings.crmContactId,
        contactName: crmContacts.displayName,
        partyId: sql<string | null>`coalesce(${schedBookings.partyId}, ${crmContacts.partyId})`,
        groupId: sql<string | null>`${schedBookings.metadata}->>'groupId'`,
        groupSeq: sql<number | null>`(${schedBookings.metadata}->>'groupSeq')::int`,
      })
      .from(schedBookings)
      .innerJoin(schedEventTypes, eq(schedEventTypes.id, schedBookings.eventTypeId))
      .leftJoin(
        crmContacts,
        and(
          eq(crmContacts.orgId, schedBookings.orgId),
          eq(crmContacts.id, schedBookings.crmContactId),
          isNull(crmContacts.deletedAt),
        ),
      )
      .where(upcomingWhere(ctx.tenantId, from))
      .orderBy(asc(schedBookings.startTime), asc(schedBookings.id))
      .limit(MAX_UPCOMING),
  );
  return groupJourneyClients(
    rows.map(({ contactName, attendeeName, ...r }) => ({
      ...r,
      start: r.start.toISOString(),
      name: attendeeName ?? contactName,
    })),
  );
}

/** One page of people with nothing booked from `from` on, by name. Empty without CRM view. A person
 *  can have several contact records (one party): one row, and a visit on any of them counts. */
export async function listUnbookedClients(
  crm: CoreCtx | DatasetDenied,
  opts: { from: Date; offset?: number; ownerId?: string },
): Promise<{ clients: JourneyClient[]; nextOffset: number | null }> {
  if (isDenied(crm)) return { clients: [], nextOffset: null };
  const offset = opts.offset ?? 0;
  const person = sql`coalesce(${crmContacts.partyId}, ${crmContacts.id})`;
  const twin = alias(crmContacts, 'twin');
  const rows = await withOrgCore(crm, (tx) => {
    const people = tx
      .selectDistinctOn([person], {
        contactId: crmContacts.id,
        partyId: crmContacts.partyId,
        name: crmContacts.displayName,
      })
      .from(crmContacts)
      .where(
        and(
          eq(crmContacts.orgId, crm.tenantId),
          isNull(crmContacts.deletedAt),
          isNotNull(crmContacts.displayName),
          opts.ownerId ? eq(crmContacts.ownerId, opts.ownerId) : undefined,
          sql`not exists (${tx
            .select({ one: sql`1` })
            .from(schedBookings)
            .leftJoin(
              twin,
              and(eq(twin.orgId, schedBookings.orgId), eq(twin.id, schedBookings.crmContactId)),
            )
            .where(
              and(
                upcomingWhere(crm.tenantId, opts.from),
                sql`(${schedBookings.crmContactId} = ${crmContacts.id} or ${crmContacts.partyId} in (${schedBookings.partyId}, ${twin.partyId}))`,
              ),
            )})`,
        ),
      )
      .orderBy(person, asc(crmContacts.displayName), asc(crmContacts.id))
      .as('people');
    return tx
      .select()
      .from(people)
      .orderBy(asc(people.name), asc(people.contactId))
      .limit(PAGE + 1)
      .offset(offset);
  });
  return {
    clients: rows.slice(0, PAGE).map((r) => ({
      key: r.partyId ?? r.contactId,
      name: r.name,
      partyId: r.partyId,
      contactId: r.contactId,
      visits: [],
    })),
    nextOffset: rows.length > PAGE ? offset + PAGE : null,
  };
}
