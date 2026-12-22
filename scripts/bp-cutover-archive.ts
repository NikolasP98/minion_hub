import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { ORG, uuid5 } from './bp-import';
import { allocationTargetWitness } from './bp-cutover-release';

const sourceTables = {
  'cosmiatria_local.configuracion': 'id',
  'cosmiatria_local.control_seguimiento': 'id_control',
  'cosmiatria_local.permiso_inicio': 'id_tratamiento',
  'public.antecedente_alergia': 'id_alergia',
  'public.antecedente_alimentario': 'id_habito',
  'public.antecedente_clinico': 'id_antecedente',
  'public.antecedente_hospitalizacion': 'id_hospitalizacion',
  'public.antecedente_sustancia': 'id_consumo',
  'public.asignacion_devolucion': 'id_asignacion_devolucion',
  'public.asignacion_pago': 'id_asignacion',
  'public.consulta_borrador': 'id_borrador',
  'public.consulta_clinica': 'id_consulta',
  'public.consulta_correccion': 'id_correccion',
  'public.control_clinico': 'id_control',
  'public.control_reprogramacion': 'id_reprogramacion',
  'public.cuenta_acceso': 'id_usuario',
  'public.descuento': 'id_tipo_descuento',
  'public.detalle_venta': 'id_detalle_venta',
  'public.devolucion': 'id_devolucion',
  'public.diagnostico': 'id_diagnostico',
  'public.examen_fisico': 'id_examen',
  'public.forma_pago': 'id_forma_pago',
  'public.hc_migracion': 'version',
  'public.historia_clinica': 'id_historia_clinica',
  'public.medico': 'id_medico',
  'public.paciente': 'id_paciente',
  'public.pago': 'id_pago',
  'public.pago_aplicacion': 'id_aplicacion',
  'public.plan_closer': 'id_plan_closer',
  'public.plan_trabajo': 'id_plan',
  'public.plan_tratamiento': 'id_plan_tratamiento',
  'public.plan_tratamiento_servicio_producto_closer': 'id_item_closer',
  'public.precio_tratamiento': 'id_precio',
  'public.reversion_pago': 'id_reversion_pago',
  'public.seguimiento_comercial': 'id_seguimiento',
  'public.solicitud_comercial': 'id_solicitud',
  'public.tratamiento': 'id_tratamiento',
  'public.tratamiento_realizado': 'id_realizacion',
  'public.usuario': 'id_usuario',
  'public.venta': 'id_venta',
  'recepcion_local.espera': 'id_espera',
  'recepcion_local.solicitud': 'id_solicitud',
} as const;

type SourceTable = keyof typeof sourceTables;
type RecordRow = { source_table: SourceTable; source_key: string; payload: string };
type Allocation = {
  source_key: string;
  sale: string;
  line: string;
  amount: string;
  origin: string;
  recorded: string;
  payment_id: string;
  direct_line: string;
  plan: string;
  installment_line: string;
  source_payment: string;
};
type SourceBundle = {
  records: RecordRow[];
  allocations: Allocation[];
  excludedSessions: number;
  useAllocationArchiveOnly: boolean;
};

export function loadArchiveSource(container: string, database: string): SourceBundle {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container) || !/^[a-z][a-z0-9_]*$/.test(database)) {
    throw new Error('invalid isolated source configuration');
  }
  const inspect = execFileSync(
    'docker',
    [
      'inspect',
      '--type=container',
      '--format={{.State.Running}}:{{.HostConfig.NetworkMode}}',
      container,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  if (inspect.trim() !== 'true:none') throw new Error('source is not an isolated restore');
  const reads = Object.entries(sourceTables).map(([table, key]) => {
    const payload =
      table === 'public.cuenta_acceso'
        ? "jsonb_build_object('id_usuario',t.id_usuario,'habilitado',t.habilitado,'version_acceso',t.version_acceso,'actualizado_en',t.actualizado_en)"
        : 'to_jsonb(t)';
    return `select '${table}' as source_table, t.${key}::text as source_key, ${payload}::text as payload from ${table} t`;
  });
  const output = execFileSync(
    'docker',
    [
      'exec',
      '-i',
      container,
      'psql',
      '-XAtq',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      database,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
      input: `begin isolation level repeatable read read only;
      set local timezone='UTC'; set local statement_timeout='30s';
      select jsonb_build_object(
        'tables', (select jsonb_agg(schemaname||'.'||tablename) from pg_catalog.pg_tables where schemaname in ('public','cosmiatria_local','recepcion_local')),
        'records', (select jsonb_agg(to_jsonb(r) order by r.source_table collate "C",r.source_key collate "C") from (${reads.join(' union all ')}) r),
        'excludedSessions', (select count(*) from public.sesion_acceso),
        'useAllocationArchiveOnly', exists(select from public.pago_aplicacion) or exists(select from public.reversion_pago) or exists(select from public.asignacion_devolucion),
        'allocations', (select coalesce(jsonb_agg(jsonb_build_object('source_key',a.id_asignacion::text,
          'sale',d.id_venta::text,'line',d.id_detalle_venta::text,'source_payment',p.id_pago::text,
          'amount',a.importe::text,'origin',a.origen,'recorded',a.fecha_registro)), '[]')
          from public.asignacion_pago a join public.pago p on p.id_pago=a.id_pago and p.estado='CONFIRMADO'
          join public.detalle_venta d on p.id_venta=d.id_venta and d.id_detalle_venta=a.id_detalle_venta)
      ); rollback;`,
    },
  );
  const result = JSON.parse(output) as Omit<SourceBundle, 'allocations'> & {
    tables: string[];
    allocations: Omit<Allocation, 'direct_line' | 'plan' | 'payment_id' | 'installment_line'>[];
  };
  const known = [...Object.keys(sourceTables), 'public.sesion_acceso'];
  if (
    result.tables.length !== known.length ||
    known.some((table) => !result.tables.includes(table))
  ) {
    throw new Error('source catalog changed');
  }
  const count = result.records.filter(
    (record) => record.source_table === 'public.asignacion_pago',
  ).length;
  // TODO(handoff): Project later application/reversal rows after their overlap
  // with original allocations is reconciled. Archive remains complete (Hub #1623).
  const useAllocationArchiveOnly =
    result.useAllocationArchiveOnly || count !== result.allocations.length;
  return {
    ...result,
    useAllocationArchiveOnly,
    allocations: result.allocations.map((row) => ({
      ...row,
      payment_id: uuid5(`payment:pago:${row.source_payment}`),
      direct_line: uuid5(`line:detalle_venta:${row.line}`),
      plan: uuid5(`plan:venta:${row.sale}`),
      installment_line: uuid5(`line:pago:${row.source_payment}`),
    })),
  };
}

export function clinicSourceDigest(source: SourceBundle) {
  const records = [...source.records].sort(
    (left, right) =>
      left.source_table.localeCompare(right.source_table) ||
      left.source_key.localeCompare(right.source_key),
  );
  const allocations = [...source.allocations].sort((left, right) =>
    left.source_key.localeCompare(right.source_key),
  );
  return createHash('sha256')
    .update(
      JSON.stringify({
        records,
        allocations,
        archiveOnly: source.useAllocationArchiveOnly,
        excludedSessions: source.excludedSessions,
      }),
    )
    .digest('hex');
}

export async function archiveClinicSnapshot(
  db: ReturnType<typeof postgres>,
  source: SourceBundle,
  cutoff: string,
  apply: boolean,
) {
  const sourceCutoff = new Date(cutoff).toISOString();
  const digest = clinicSourceDigest(source);
  const candidate = uuid5(`archive:${sourceCutoff}`);
  return db.begin(
    apply ? 'read write' : 'isolation level repeatable read read only',
    async (tx) => {
      await tx`set local statement_timeout='30s'`;
      const [org] =
        await tx`select id from public.organizations where id=${ORG} and status='active' and kind='business'`;
      if (!org) throw new Error('unexpected target organization');
      if (apply)
        await tx`select pg_advisory_xact_lock(hashtextextended(${`clinic-cutover:${ORG}`},0))`;
      const [previous] = await tx<
        { digest: string }[]
      >`select digest from clinic_cutover.snapshots where org_id=${ORG} and id=${candidate}`;
      if (previous && previous.digest !== digest)
        throw new Error('different source contents at identical cutoff');
      const [newer] =
        await tx`select 1 from clinic_cutover.snapshots where org_id=${ORG} and source_cutoff > ${sourceCutoff}::timestamptz limit 1`;
      if (apply && newer && !previous) throw new Error('archive already contains a newer snapshot');
      const [identical] = await tx<
        { id: string }[]
      >`select id from clinic_cutover.snapshots where org_id=${ORG} and digest=${digest}`;
      const snapshot = identical?.id ?? candidate;
      const expectedPayments = source.records.filter(
        (record) => record.source_table === 'public.pago',
      );
      const coverage = await tx<
        {
          source_payment: string;
          expected_amount: string | null;
          allocated_amount: string;
          disposition: string;
        }[]
      >`select source_payment,expected_amount::text,allocated_amount::text,disposition
        from clinic_cutover.payment_coverage(${JSON.stringify(expectedPayments)}::text::jsonb,
          ${JSON.stringify(source.allocations)}::text::jsonb)`;
      const blockedPayments = coverage.filter(
        (row) => row.disposition !== 'covered' && row.disposition !== 'zero',
      ).length;
      const [durable] = await tx<{ projected_rows: number; projection_digest: string }[]>`
        select projected_rows, projection_digest from clinic_cutover.projection_receipts where org_id=${ORG} and snapshot_id=${snapshot}`;
      const [durableCount] = await tx<{ count: number }[]>`
        select count(*)::int count from public.clinic_payment_allocations where org_id=${ORG} and snapshot_id=${snapshot}`;
      if ((durable?.projected_rows ?? 0) !== durableCount?.count)
        throw new Error('projection receipt mismatch');

      if (apply && !durable && !source.useAllocationArchiveOnly && source.allocations.length) {
        await tx`select id from public.pos_payments where org_id=${ORG}
        and id=any(${tx.array([...new Set(source.allocations.map((row) => row.payment_id))])}::uuid[])
        order by id for share`;
        await tx`select t.id from public.pos_tickets t where t.org_id=${ORG} and exists(
          select 1 from public.pos_payments p where p.org_id=t.org_id and p.ticket_id=t.id
            and p.id=any(${tx.array(source.allocations.map((row) => row.payment_id))}::uuid[])
        ) order by t.id for share`;
        await tx`select id from public.pos_ticket_lines where org_id=${ORG}
          and id=any(${tx.array(source.allocations.flatMap((row) => [row.direct_line, row.installment_line]))}::uuid[])
          order by id for share`;
        await tx`select id from public.pos_payment_plans where org_id=${ORG}
          and id=any(${tx.array(source.allocations.map((row) => row.plan))}::uuid[]) order by id for share`;
      }

      // Use existing imported payment/plan/ticket IDs only. Require full payment
      // coverage and exact sums for each referenced payment before storing any
      // allocation projection. The raw archive remains complete on conflicts.
      const sourceMoneyRecords = source.records.filter(
        (record) =>
          record.source_table === 'public.venta' || record.source_table === 'public.detalle_venta',
      );
      const mapped = await tx<
        {
          source_key: string;
          sale: string;
          line: string;
          amount: string;
          origin: string;
          recorded: string;
          payment_id: string;
          ticket_line_id: string | null;
          target_line_id: string | null;
          source_payment: string;
          plan_id: string | null;
          reconciled: boolean;
        }[]
      >`with source as (
      select * from jsonb_to_recordset(${JSON.stringify(source.useAllocationArchiveOnly ? [] : source.allocations)}::text::jsonb)
      as r(source_key text,sale text,line text,amount numeric,origin text,recorded timestamptz,payment_id uuid,
        direct_line uuid,plan uuid,installment_line uuid,source_payment text)
    ), totals as (select payment_id,sum(amount) amount from source group by payment_id),
      line_totals as (select sale,line,sum(amount) amount from source group by sale,line),
      sale_totals as (select sale,sum(amount) amount from source group by sale),
      archived as (
        select source_table,source_key,payload::jsonb payload from
          jsonb_to_recordset(${JSON.stringify(sourceMoneyRecords)}::text::jsonb)
            as record(source_table text,source_key text,payload text)
      )
    select s.source_key,s.sale,s.line,s.amount::text,s.origin,s.recorded::text,s.payment_id,
      direct.id ticket_line_id,case when direct.id is null then installment.plan_id end plan_id,
      coalesce(direct.id,installment.id) target_line_id,s.source_payment,
      (p.id is not null and t.id is not null and (direct.id is not null or installment.id is not null)
        and coalesce(limits.amount<= (source_line.payload->>'precio_final')::numeric,false)
        and coalesce(sale_limits.amount<= (source_sale.payload->>'total_final')::numeric,false)) as reconciled
    from source s join totals using(payment_id)
    join line_totals limits using(sale,line)
    join sale_totals sale_limits using(sale)
    left join archived source_sale on source_sale.source_table='public.venta' and source_sale.source_key=s.sale
    left join archived source_line on source_line.source_table='public.detalle_venta' and source_line.source_key=s.line
      and source_line.payload->>'id_venta'=s.sale and source_line.payload->>'estado_vinculo'='ACTIVO'
    left join public.pos_payments p on p.org_id=${ORG} and p.id=s.payment_id and p.amount=totals.amount
      and p.metadata->'import'->>'source'='bp' and p.metadata->'import'->>'id'=s.source_payment
    left join public.pos_tickets t on t.org_id=${ORG} and t.id=p.ticket_id
      and t.metadata->'import'->>'source'='bp' and t.metadata->'import'->>'venta'=s.sale
    left join public.pos_ticket_lines direct on direct.org_id=${ORG} and direct.ticket_id=t.id and direct.id=s.direct_line
      and direct.total=(source_line.payload->>'precio_final')::numeric and t.total=(source_sale.payload->>'total_final')::numeric
    left join public.pos_payment_plans plan on plan.org_id=${ORG} and plan.id=s.plan
      and plan.total_amount=(source_sale.payload->>'total_final')::numeric
    left join public.pos_ticket_lines installment on installment.org_id=${ORG} and installment.ticket_id=t.id
      and installment.id=s.installment_line and installment.plan_id=plan.id and installment.total=totals.amount and t.total=totals.amount`;
      const projectable =
        blockedPayments === 0 &&
        !source.useAllocationArchiveOnly &&
        mapped.every((row) => row.reconciled);
      const projectionDigest = createHash('sha256')
        .update(
          JSON.stringify([...mapped].sort((a, b) => a.source_key.localeCompare(b.source_key))),
        )
        .digest('hex');
      const writeProjection = apply && !newer && projectable && !durable && mapped.length > 0;
      const stats = {
        snapshot,
        sourceDigest: digest,
        projectedRows: writeProjection ? mapped.length : (durableCount?.count ?? 0),
        projectionDigest: writeProjection ? projectionDigest : (durable?.projection_digest ?? null),
        projectionCurrent: Boolean(
          projectable && (!durable || durable.projection_digest === projectionDigest),
        ),
        records: source.records.length,
        sourceTables: Object.keys(sourceTables).length,
        sourceDrafts: source.records.filter(
          (row) => row.source_table === 'public.consulta_borrador',
        ).length,
        excludedSessions: source.excludedSessions,
        confirmedPaymentRows: coverage.filter((row) => row.disposition !== 'unexpected').length,
        unexpectedAllocationPayments: coverage.filter((row) => row.disposition === 'unexpected')
          .length,
        blockedPayments,
        allocations: source.allocations.length,
        allocationProjectionEligible: projectable,
        allocatable: projectable ? mapped.length : 0,
        alreadyArchived: Boolean(identical),
        applied: apply && (!identical || writeProjection),
      };
      if (!stats.applied) return stats;
      if (!identical) {
        await tx`insert into clinic_cutover.snapshots(org_id,id,source_cutoff,digest) values (${ORG},${snapshot},${sourceCutoff},${digest})`;
        await tx`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload)
      select ${ORG}::uuid,${snapshot}::uuid,r.source_table,r.source_key,r.payload::jsonb
      from jsonb_to_recordset(${JSON.stringify(source.records)}::text::jsonb) as r(source_table text,source_key text,payload text)`;
        await tx`insert into clinic_cutover.payment_dispositions(
          org_id,snapshot_id,source_payment,expected_amount,allocated_amount,disposition)
          select ${ORG}::uuid,${snapshot}::uuid,d.source_payment,d.expected_amount,d.allocated_amount,d.disposition
          from jsonb_to_recordset(${JSON.stringify(coverage)}::text::jsonb)
          as d(source_payment text,expected_amount numeric,allocated_amount numeric,disposition text)`;
      }
      if (writeProjection) {
        await tx`insert into public.clinic_payment_allocations(org_id,snapshot_id,source_key,source_sale,source_line,payment_id,ticket_line_id,plan_id,amount,origin,recorded_at)
        select ${ORG}::uuid,${snapshot}::uuid,r.source_key,r.sale,r.line,r.payment_id,r.ticket_line_id,r.plan_id,r.amount,r.origin,r.recorded
        from jsonb_to_recordset(${JSON.stringify(mapped)}::text::jsonb) as r(source_key text,sale text,line text,
          payment_id uuid,ticket_line_id uuid,plan_id uuid,amount numeric,origin text,recorded timestamptz)`;
        await tx`insert into clinic_cutover.allocation_witness_lines(org_id,snapshot_id,source_key,source_payment,target_line_id)
          select ${ORG}::uuid,${snapshot}::uuid,w.source_key,w.source_payment,w.target_line_id
          from jsonb_to_recordset(${JSON.stringify(mapped)}::text::jsonb)
            as w(source_key text,source_payment text,target_line_id uuid)`;
        const witness = await allocationTargetWitness(tx, snapshot);
        if (witness.rows !== mapped.length) throw new Error('destination receipt mismatch');
        await tx`insert into clinic_cutover.projection_receipts(org_id,snapshot_id,projection_digest,target_digest,projected_rows)
          values (${ORG},${snapshot},${projectionDigest},${witness.digest},${mapped.length})`;
      }
      const [receipt] = await tx<{ records: number; allocations: number }[]>`select
      (select count(*)::int from clinic_cutover.records where org_id=${ORG} and snapshot_id=${snapshot}) records,
      (select count(*)::int from public.clinic_payment_allocations where org_id=${ORG} and snapshot_id=${snapshot}) allocations`;
      if (receipt?.records !== stats.records || receipt.allocations !== stats.projectedRows)
        throw new Error('archive receipt mismatch');
      return stats;
    },
  );
}

export function cutoverDatabase() {
  const url = new URL(process.env.SUPABASE_DB_URL ?? '');
  const project = process.env.BP_IMPORT_SUPABASE_PROJECT ?? '';
  const hosted =
    /^[a-z0-9]{20}$/.test(project) &&
    (url.hostname === `db.${project}.supabase.co` ||
      (url.hostname.endsWith('.pooler.supabase.com') && url.username.endsWith(`.${project}`)));
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    (!hosted && url.hostname !== '127.0.0.1')
  ) {
    throw new Error('unexpected destination');
  }
  return { url, hosted };
}

// Bun --env-file=<private file> supplies the database URL and source configuration.
// A normal run is read-only. --apply archives a verified cutoff without publishing it.
if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const apply = args.length === 1 && args[0] === '--apply';
    if (args.length && !apply) throw new Error('unexpected arguments');
    const cutoff = process.env.BP_IMPORT_SOURCE_CUTOFF ?? '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(cutoff))
      throw new Error('source cutoff needs a timezone');
    const { url, hosted } = cutoverDatabase();
    // TODO(handoff): production qualification needs current signed source and destination evidence (Hub #1623).
    if (apply && hosted) throw new Error('hosted apply awaits cutover qualification');
    const source = loadArchiveSource(
      process.env.BP_IMPORT_SOURCE_CONTAINER ?? '',
      process.env.BP_IMPORT_SOURCE_DATABASE ?? '',
    );
    if (apply) {
      const path = process.env.BP_IMPORT_SOURCE_MANIFEST_FILE;
      if (!path) throw new Error('verified source manifest required');
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
        cutoff?: string;
        digest?: string;
      };
      if (manifest.cutoff !== cutoff || manifest.digest !== clinicSourceDigest(source))
        throw new Error('source differs from verified manifest');
    }
    const db = postgres(url.href, {
      prepare: false,
      max: 1,
      connect_timeout: 10,
      onnotice: () => {},
    });
    try {
      console.log(JSON.stringify(await archiveClinicSnapshot(db, source, cutoff, apply)));
    } finally {
      await db.end();
    }
  } catch {
    console.error(
      'Clinic archive failed. Verify the isolated source, source catalog, cutoff and migrated target.',
    );
    process.exitCode = 1;
  }
}
