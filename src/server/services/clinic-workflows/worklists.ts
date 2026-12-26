import { error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreTx } from '$server/db/with-org-core';
import type { WorkflowScope } from './service';
import type { ClinicRole } from './clinical';
import type { ArchivedEntry } from './imported-history';

export type ClinicWorkspace = {
  view: 'cases' | 'commercial' | 'controls';
  day?: string;
  archivedEntry?: ArchivedEntry;
  controlArrival?: { id: string; controlId?: string };
};

const controlChoices = z.array(
  z.object({
    caseId: z.uuid(),
    consultationAt: z.iso.datetime({ offset: true }),
    controlId: z.string().nullable(),
    scheduledAt: z.iso.datetime({ offset: true }).nullable(),
  }),
);

export async function readControlHandoff(
  tx: CoreTx,
  ctx: WorkflowScope,
  arrival: NonNullable<ClinicWorkspace['controlArrival']>,
  caseId: string | null,
) {
  const [row] = await tx.execute<{ choices: unknown }>(sql`
    select public.clinic_control_arrival_choices(${arrival.id}::uuid,${ctx.ownerFilter ?? null}::uuid) choices`);
  if (row?.choices == null) throw error(404, 'Not found');
  const choices = controlChoices.parse(row.choices);
  if (
    caseId &&
    !choices.some(
      (choice) =>
        choice.caseId === caseId &&
        (arrival.controlId === undefined || choice.controlId === arrival.controlId),
    )
  )
    throw error(404, 'Not found');
  return { ...arrival, choices };
}

export type CalendarRow = {
  caseId: string;
  eventId: string;
  name: string | null;
  at: string;
  kind: 'consultation' | 'scheduled' | 'completed' | 'cancelled' | 'no-show';
};

export function clinicWorkspaceAccess(role: ClinicRole, handleCash: boolean) {
  return {
    calendar: ['doctor', 'cosmetologist', 'obstetrician'].includes(role),
    commercial: role === 'closer' || role === 'commercial' || (role === 'cashier' && handleCash),
  };
}

export async function readClinicCalendar(
  tx: CoreTx,
  ctx: WorkflowScope,
  filter: { day: string } | { contactId: string },
) {
  // TODO(handoff): Add verified source encounter references and calendar handoff
  // after source reconciliation and role review. See the clinic parity proposal.
  const day = 'day' in filter ? filter.day : undefined;
  const contactId = 'contactId' in filter ? filter.contactId : undefined;
  const rows = await tx.execute<CalendarRow>(sql`
    with visible as materialized (
      select w.id, c.display_name, public.clinic_workflow_case_body(w.id) body
      from public.clinic_workflow_cases w
      join public.crm_contacts c on c.id=w.contact_id and c.org_id=w.org_id::text
      where w.org_id=${ctx.tenantId}::uuid and w.domain='clinical' and c.deleted_at is null
        and (${ctx.ownerFilter ?? null}::uuid is null or c.owner_id=${ctx.ownerFilter ?? null}::uuid)
        ${contactId ? sql`and c.id=${contactId}::uuid` : sql``}
    ), events as (
      select id, display_name, control->>'id' event_id, control->>'status' kind,
        ${day ? sql`control->>'scheduled'` : sql`coalesce(control->>'attendedAt',control->>'scheduled')`} event_at
      from visible cross join lateral jsonb_array_elements(body->'controls') control
      ${
        day
          ? sql`where (cast(control->>'scheduled' as timestamptz) at time zone 'America/Lima')::date=${day}::date`
          : sql`
      union all
      select id,display_name,'consultation','consultation',body->'consultation'->>'at' from visible
        where body->'consultation'->>'finalized'='true'`
      }
    )
    select id "caseId",event_id "eventId",display_name name,event_at "at",kind from events
    order by event_at::timestamptz ${day ? sql`asc` : sql`desc`},id,event_id limit 100
  `);
  return Array.from(rows);
}
