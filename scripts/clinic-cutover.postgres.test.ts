import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as pgSchema from '@minion-stack/db/pg';
import {
  closeArrival,
  loadReception,
  registerArrival,
} from '../src/server/services/clinic-reception';
import { listClinicAllocations } from '../src/server/services/clinic-allocations';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveClinicSnapshot } from './bp-cutover-archive';
import { allocationTargetWitness, changeClinicAllocationRelease } from './bp-cutover-release';
import { ORG, uuid5 } from './bp-import';

const url = process.env.BP_CUTOVER_QA_DB_URL;
if (!url && process.env.BP_CLINIC_REQUIRED_QA === '1')
  throw new Error('clinic PostgreSQL fixture URL is required');
if (url && (new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/clinic_qa')) {
  throw new Error('clinic integration tests require their isolated loopback database');
}

describe.skipIf(!url)('clinic cutover migrations on disposable PostgreSQL', () => {
  const db = postgres(url ?? 'postgres://localhost/unused', { prepare: false, max: 1 });
  const other = randomUUID();
  const authorized = randomUUID();
  const denied = randomUUID();
  const contact = randomUUID();
  const otherContact = randomUUID();
  const arrival = randomUUID();
  const payId = uuid5('payment:pago:1');
  const ticket = uuid5('ticket:venta:3');
  const line = uuid5('line:detalle_venta:2');
  const plan = uuid5('plan:venta:4');
  const installment = uuid5('ticket:pago:5');
  const installmentLine = uuid5('line:pago:5');
  const paymentTwo = uuid5('payment:pago:5');
  const cutoff = '2026-01-01T12:00:00Z';
  const snapshot = uuid5(`archive:${new Date(cutoff).toISOString()}`);
  const date = '2026-01-01T11:00:00Z';
  const draft = JSON.stringify({
    version_borrador: 7,
    contenido: { examen: {}, paciente: {} },
    id_usuario_propietario: 7,
  });
  const source: Parameters<typeof archiveClinicSnapshot>[1] = {
    records: [
      { source_table: 'public.venta', source_key: '3', payload: '{"total_final":4.5}' },
      { source_table: 'public.venta', source_key: '4', payload: '{"total_final":5}' },
      {
        source_table: 'public.detalle_venta',
        source_key: '2',
        payload: '{"id_venta":3,"precio_final":4.5,"estado_vinculo":"ACTIVO"}',
      },
      {
        source_table: 'public.detalle_venta',
        source_key: '6',
        payload: '{"id_venta":4,"precio_final":5,"estado_vinculo":"ACTIVO"}',
      },

      {
        source_table: 'public.pago',
        source_key: '1',
        payload: '{"estado":"CONFIRMADO","id_venta":3,"monto":4.5}',
      },
      {
        source_table: 'public.pago',
        source_key: '5',
        payload: '{"estado":"CONFIRMADO","id_venta":4,"monto":2.5}',
      },
      { source_table: 'public.consulta_borrador', source_key: 'source-draft', payload: draft },
      {
        source_table: 'public.solicitud_comercial',
        source_key: 'request',
        payload: '{"respuesta":{"resultado":"fixture"}}',
      },
    ],
    allocations: [
      {
        source_key: 'a',
        sale: '3',
        line: '2',
        amount: '4.50',
        origin: 'REGISTRO',
        recorded: date,
        payment_id: payId,
        direct_line: line,
        plan: uuid5('plan:venta:3'),
        installment_line: uuid5('line:pago:1'),
        source_payment: '1',
      },
      {
        source_key: 'b',
        sale: '4',
        line: '6',
        amount: '2.50',
        origin: 'REGISTRO',
        recorded: date,
        payment_id: paymentTwo,
        direct_line: uuid5('line:detalle_venta:6'),
        plan,
        installment_line: installmentLine,
        source_payment: '5',
      },
    ],
    excludedSessions: 1,
    useAllocationArchiveOnly: false,
  };

  beforeAll(async () => {
    for (const path of [
      'scripts/qa/seed/clinic-cutover-fixture.sql',
      'supabase/migrations/20261221180000_clinic_cutover_archive.sql',
      'supabase/migrations/20261221180050_clinic_runtime_enablement.sql',
      'supabase/migrations/20261221180100_clinic_reception_queue.sql',
      'supabase/migrations/20261221180200_clinic_draft_review.sql',
      'supabase/migrations/20261221181250_clinic_arrival_kind.sql',
    ])
      await db.unsafe(readFileSync(path, 'utf8')).simple();
    await db`insert into public.organizations values (${ORG},'business','active'),(${other},'business','active')`;
    await db`insert into clinic_cutover.runtime_enablement values (${ORG},true,true,'synthetic')`;
    await db`insert into public.profiles values (${authorized}),(${denied})`;
    await db`insert into public.organization_members values (${ORG},${authorized}),(${other},${denied})`;
    await db`insert into public.crm_contacts(id,org_id,display_name) values
      (${contact},${ORG},'Fixture Patient'),(${otherContact},${other},'Other Tenant Fixture')`;
    await db`insert into public.clinic_reception_staff values (${ORG},${authorized})`;
    await db`insert into public.pos_tickets values (${ticket},${ORG},'{"import":{"source":"bp","venta":3}}',4.5),
      (${installment},${ORG},'{"import":{"source":"bp","venta":4}}',2.5)`;
    await db`insert into public.pos_payment_plans values (${plan},${ORG},5)`;
    await db`insert into public.pos_payments values (${payId},${ORG},${ticket},4.5,'{"import":{"source":"bp","id":1}}'),
      (${paymentTwo},${ORG},${installment},2.5,'{"import":{"source":"bp","id":5}}')`;
    await db`insert into public.pos_ticket_lines values (${line},${ORG},${ticket},null,4.5),(${installmentLine},${ORG},${installment},${plan},2.5)`;
  });
  afterAll(() => db.end());

  const asUser = <T>(
    org: string,
    profile: string,
    fn: (tx: postgres.TransactionSql) => Promise<T>,
  ) =>
    db.begin(async (tx) => {
      await tx`set local role app_ledger`;
      await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${profile},true)`;
      return fn(tx);
    });

  it('preserves a patientless draft and immutable allocation lines without touching POS', async () => {
    expect(await archiveClinicSnapshot(db, source, cutoff, false)).toMatchObject({
      applied: false,
      allocatable: 2,
    });
    expect(await db`select id from clinic_cutover.snapshots`).toHaveLength(0);
    await db`update public.pos_ticket_lines set total=4.25 where id=${line}`;
    expect(await archiveClinicSnapshot(db, source, cutoff, false)).toMatchObject({
      allocationProjectionEligible: false,
    });
    await db`update public.pos_ticket_lines set total=4.5 where id=${line}`;
    await db`update public.pos_payments set amount=4.25 where id=${payId}`;
    expect(await archiveClinicSnapshot(db, source, cutoff, true)).toMatchObject({
      applied: true,
      allocationProjectionEligible: false,
      projectedRows: 0,
    });
    expect(await db`select source_key from public.clinic_payment_allocations`).toHaveLength(0);
    await expect(
      changeClinicAllocationRelease(db, {
        action: 'publish',
        requestId: randomUUID(),
        snapshot,
        projectionDigest: '0'.repeat(64),
      }),
    ).rejects.toThrow('verified projection receipt required');
    await db`update public.pos_payments set amount=4.5 where id=${payId}`;
    expect(await archiveClinicSnapshot(db, source, cutoff, true)).toMatchObject({
      applied: true,
      projectedRows: 2,
      alreadyArchived: true,
      allocatable: 2,
    });
    expect(await archiveClinicSnapshot(db, source, cutoff, true)).toMatchObject({
      applied: false,
      alreadyArchived: true,
    });
    expect(
      await db`select payload from clinic_cutover.records where source_table='public.consulta_borrador'`,
    ).toEqual([{ payload: JSON.parse(draft) }]);
    expect(
      await db`select source_line,plan_id,ticket_line_id from public.clinic_payment_allocations order by source_key`,
    ).toEqual([
      { source_line: '2', plan_id: null, ticket_line_id: line },
      { source_line: '6', plan_id: plan, ticket_line_id: null },
    ]);
    expect(await db`select amount::text from public.pos_payments order by amount`).toEqual([
      { amount: '2.5' },
      { amount: '4.5' },
    ]);
    await expect(
      archiveClinicSnapshot(db, { ...source, records: [] }, cutoff, true),
    ).rejects.toThrow('identical cutoff');
    await expect(archiveClinicSnapshot(db, source, '2025-01-01T12:00:00Z', true)).rejects.toThrow(
      'newer snapshot',
    );
  });

  it('exposes only released allocations to the correct tenant and never exposes the archived draft to app roles', async () => {
    expect(
      await asUser(
        ORG,
        authorized,
        (tx) => tx`select source_line from public.clinic_payment_allocations`,
      ),
    ).toHaveLength(0);
    const state = await archiveClinicSnapshot(db, source, cutoff, false);
    const publish = {
      action: 'publish' as const,
      requestId: randomUUID(),
      snapshot,
      projectionDigest: state.projectionDigest ?? '',
    };
    await db`update public.pos_payments set amount=4.25 where id=${payId}`;
    await expect(changeClinicAllocationRelease(db, publish)).rejects.toThrow(
      'destination changed after projection',
    );
    await db`update public.pos_payments set amount=4.5 where id=${payId}`;
    await db`update public.pos_ticket_lines set total=2.25 where id=${installmentLine}`;
    await expect(changeClinicAllocationRelease(db, publish)).rejects.toThrow(
      'destination changed after projection',
    );
    await db`update public.pos_ticket_lines set total=2.5 where id=${installmentLine}`;
    const competing = postgres(url!, { prepare: false, max: 1 });
    try {
      await db.begin(async (tx) => {
        expect((await allocationTargetWitness(tx, snapshot)).rows).toBe(2);
        await expect(competing`select id from public.pos_ticket_lines where id=${installmentLine}
          for update nowait`).rejects.toMatchObject({ code: '55P03' });
      });
    } finally {
      await competing.end();
    }
    expect(await changeClinicAllocationRelease(db, publish)).toMatchObject({ replayed: false });
    expect(await changeClinicAllocationRelease(db, publish)).toMatchObject({ replayed: true });
    const scoped = { db: drizzle(db, { schema: pgSchema }), tenantId: ORG, profileId: authorized };
    expect(await listClinicAllocations(scoped, ticket)).toEqual([
      expect.objectContaining({
        sourceLine: '2',
        installment: false,
        lineLabel: 'Synthetic line',
        planTitle: null,
      }),
    ]);
    expect(await listClinicAllocations(scoped, installment)).toEqual([
      expect.objectContaining({ sourceLine: '6', installment: true, planTitle: 'Synthetic plan' }),
    ]);
    expect(
      await listClinicAllocations({ ...scoped, tenantId: other, profileId: denied }, installment),
    ).toEqual([]);
    expect(
      await asUser(
        ORG,
        authorized,
        (tx) => tx`select source_line from public.clinic_payment_allocations`,
      ),
    ).toHaveLength(2);
    expect(
      await asUser(
        other,
        denied,
        (tx) => tx`select source_line from public.clinic_payment_allocations`,
      ),
    ).toHaveLength(0);
    await expect(
      asUser(ORG, authorized, (tx) => tx`select payload from clinic_cutover.records`),
    ).rejects.toMatchObject({ code: '42501' });
    expect(
      await asUser(ORG, authorized, (tx) => tx`select * from public.clinic_assigned_drafts()`),
    ).toHaveLength(0);
    await db`insert into clinic_cutover.draft_review_grants(org_id,profile_id,snapshot_id,source_key)
      values (${ORG},${authorized},${snapshot},'source-draft')`;
    expect(
      await asUser(
        ORG,
        authorized,
        (tx) => tx`select matched_patient,source_version from public.clinic_assigned_drafts()`,
      ),
    ).toEqual([{ matched_patient: false, source_version: '7' }]);
    expect(
      await asUser(ORG, denied, (tx) => tx`select * from public.clinic_assigned_drafts()`),
    ).toHaveLength(0);
    expect(
      await asUser(other, authorized, (tx) => tx`select * from public.clinic_assigned_drafts()`),
    ).toHaveLength(0);
    await changeClinicAllocationRelease(db, {
      ...publish,
      requestId: randomUUID(),
      action: 'withdraw',
    });
    expect(await db`select action from clinic_cutover.release_events order by recorded_at`).toEqual(
      [{ action: 'publish' }, { action: 'withdraw' }],
    );
    expect(await db`select source_key from clinic_cutover.records`).toHaveLength(
      source.records.length,
    );
    expect(
      await asUser(
        ORG,
        authorized,
        (tx) => tx`select source_line from public.clinic_payment_allocations`,
      ),
    ).toHaveLength(0);
    expect(await db`select id from public.pos_payments`).toHaveLength(2);
  });

  it('archives a confirmed payment with a missing allocation and refuses publication', async () => {
    const next = '2026-01-01T13:00:00Z';
    const nativePayment = uuid5('payment:pago:7');
    const nativeTicket = uuid5('ticket:pago:7');
    await db`insert into public.pos_tickets values (${nativeTicket},${ORG},'{"import":{"source":"bp","venta":"4"}}',2.5)`;
    await db`insert into public.pos_payments values (${nativePayment},${ORG},${nativeTicket},2.5,'{"import":{"source":"bp","id":"7"}}')`;
    const nextSource: Parameters<typeof archiveClinicSnapshot>[1] = {
      ...source,
      records: [
        ...source.records,
        {
          source_table: 'public.pago',
          source_key: '7',
          payload: '{"estado":"CONFIRMADO","id_venta":4,"monto":2.5}',
        },
      ],
    };
    const result = await archiveClinicSnapshot(db, nextSource, next, true);
    const id = uuid5(`archive:${new Date(next).toISOString()}`);
    expect(result.projectionDigest).toBeNull();
    expect(
      await db`select source_payment,disposition from clinic_cutover.payment_dispositions
      where snapshot_id=${id} and source_payment='7'`,
    ).toEqual([{ source_payment: '7', disposition: 'missing' }]);
    await expect(
      changeClinicAllocationRelease(db, {
        action: 'publish',
        requestId: randomUUID(),
        snapshot: id,
        projectionDigest: '',
      }),
    ).rejects.toThrow('verified projection receipt required');
  });

  it('isolates arrival records and permits only one terminal transition', async () => {
    await asUser(
      ORG,
      authorized,
      (tx) => tx`insert into public.clinic_arrivals(org_id,id,contact_id,clinic_day,arrived_by)
      values (${ORG},${arrival},${contact},current_date,${authorized})`,
    );
    await expect(
      asUser(
        ORG,
        authorized,
        (tx) => tx`insert into public.clinic_arrivals(org_id,id,contact_id,clinic_day,arrived_by)
      values (${ORG},${randomUUID()},${otherContact},current_date,${authorized})`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect(
      await asUser(other, denied, (tx) => tx`select id from public.clinic_arrivals`),
    ).toHaveLength(0);
    expect(
      await asUser(ORG, denied, (tx) => tx`select id from public.clinic_arrivals`),
    ).toHaveLength(0);
    const changed = await asUser(
      ORG,
      authorized,
      (tx) => tx`update public.clinic_arrivals
      set status='attended',closed_by=${authorized},closed_at=now() where id=${arrival} returning id`,
    );
    expect(changed).toHaveLength(1);
    expect(
      await asUser(
        ORG,
        authorized,
        (tx) => tx`update public.clinic_arrivals
      set status='withdrawn',closed_by=${authorized},closed_at=now() where id=${arrival} returning id`,
      ),
    ).toHaveLength(0);
  });
  it('finds an exact document only within authorized reception and CRM scope', async () => {
    const party = randomUUID();
    const foreignParty = randomUUID();
    const crossLink = randomUUID();
    await db`insert into public.parties values (${party},${ORG},'SYN-044'),(${foreignParty},${other},'SYN-044')`;
    await db`update public.crm_contacts set party_id=${party},owner_id=${authorized},display_name='Synthetic arrival'
      where id=${contact}`;
    await db`insert into public.crm_contacts(id,org_id,display_name,owner_id,party_id) values
      (${crossLink},${ORG},'Synthetic invalid link',${authorized},${foreignParty})`;
    const ctx = {
      db: drizzle(db, { schema: pgSchema }),
      tenantId: ORG,
      profileId: authorized,
      ownerOnly: true,
      maySearchDocument: true,
    };
    expect((await loadReception(ctx, 'syn-044', 'document')).contacts).toEqual([
      { id: contact, name: 'Synthetic arrival' },
    ]);
    expect((await loadReception(ctx, 'SYN-04', 'document')).contacts).toEqual([]);
    await expect(
      loadReception({ ...ctx, maySearchDocument: false }, 'SYN-044', 'document'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      loadReception({ ...ctx, profileId: denied }, 'SYN-044', 'document'),
    ).rejects.toMatchObject({ status: 404 });
    await db`update public.crm_contacts set owner_id=${denied} where id=${contact}`;
    expect((await loadReception(ctx, 'SYN-044', 'document')).contacts).toEqual([]);
  });
  it('binds a duplicate arrival key to its acknowledged visit even after closure', async () => {
    const scope = {
      db: drizzle(db, { schema: pgSchema }),
      tenantId: ORG,
      profileId: authorized,
      ownerOnly: false,
    };
    const first = randomUUID();
    const duplicate = randomUUID();
    expect(await registerArrival(scope, first, contact)).toBe(true);
    expect(await registerArrival(scope, duplicate, contact)).toBe(true);
    expect(await closeArrival(scope, first, 'attended')).toBe(true);
    expect(await registerArrival(scope, duplicate, contact)).toBe(true);
    expect(await registerArrival(scope, duplicate, otherContact)).toBe(false);
    expect(
      await db`select id from clinic_arrivals where org_id=${ORG} and status='waiting'`,
    ).toHaveLength(0);
    expect(
      await db`select request_id from clinic_arrival_requests where arrival_id=${first}`,
    ).toHaveLength(2);
  });
});
