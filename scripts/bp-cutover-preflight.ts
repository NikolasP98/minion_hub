import { spawnSync } from 'node:child_process';
import postgres from 'postgres';
import { fileNameFor } from './bp-clinical-records';
import { ORG, uuid5 } from './bp-import';

type Payment = { id: string; saleId: string; cents: string };
type Sale = { id: string; cents: string };
type Allocation = {
  paymentId: string;
  lineId: string;
  saleId: string;
  cents: string;
  sameSale: boolean;
};
type TargetPayment = { id: string; ticketId: string; cents: string };
type TargetTicket = {
  id: string;
  saleId: string;
  cents: string;
  postedStock: boolean;
  linkedInvoice: boolean;
};
type TargetLine = { id: string; ticketId: string; planId: string | null };
type TargetPlan = { id: string; cents: string };

export function reconcileHistory(
  source: { sales: Sale[]; payments: Payment[]; allocations: Allocation[] },
  target: {
    tickets: TargetTicket[];
    payments: TargetPayment[];
    lines: TargetLine[];
    plans: TargetPlan[];
  },
) {
  const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));
  const payments = byId(target.payments);
  const ticketsById = byId(target.tickets);
  const lines = byId(target.lines);
  const plans = byId(target.plans);
  const allocationAmounts = new Map<string, bigint>();
  const mapping = { ticketLine: 0, sourceLineOnPlan: 0, missingPayment: 0, conflict: 0 };

  for (const allocation of source.allocations) {
    const paymentId = uuid5(`payment:pago:${allocation.paymentId}`);
    const payment = payments.get(paymentId);
    const sourceLine = lines.get(uuid5(`line:detalle_venta:${allocation.lineId}`));
    const installment = lines.get(uuid5(`line:pago:${allocation.paymentId}`));
    allocationAmounts.set(
      paymentId,
      (allocationAmounts.get(paymentId) ?? 0n) + BigInt(allocation.cents),
    );

    if (!allocation.sameSale) mapping.conflict++;
    else if (!payment) mapping.missingPayment++;
    else if (ticketsById.get(payment.ticketId)?.saleId !== allocation.saleId) mapping.conflict++;
    else if (sourceLine?.ticketId === payment.ticketId) mapping.ticketLine++;
    else if (
      installment?.ticketId === payment.ticketId &&
      installment.planId === uuid5(`plan:venta:${allocation.saleId}`) &&
      plans.has(installment.planId)
    )
      mapping.sourceLineOnPlan++;
    else mapping.conflict++;
  }

  const sum = (rows: Array<{ cents: string }>) =>
    rows.reduce((total, row) => total + BigInt(row.cents), 0n);
  const reconciledSales = source.sales.filter((sale) => {
    const tickets = target.tickets.filter((ticket) => ticket.saleId === sale.id);
    const ticketIds = new Set(tickets.map((ticket) => ticket.id));
    const salePayments = source.payments.filter((payment) => payment.saleId === sale.id);
    const paid = sum(salePayments);
    const ticketTotal = sum(tickets);
    const targetPaid = sum(target.payments.filter((payment) => ticketIds.has(payment.ticketId)));
    const plan = plans.get(uuid5(`plan:venta:${sale.id}`));
    const originalTotal = BigInt(sale.cents);
    return (
      paid === targetPaid &&
      (plan
        ? BigInt(plan.cents) === originalTotal && ticketTotal === paid
        : ticketTotal === originalTotal && tickets.length === 1)
    );
  }).length;

  return {
    sourceSales: source.sales.length,
    reconciledSales,
    sourcePayments: source.payments.length,
    targetPayments: target.payments.length,
    paymentMismatches: source.payments.filter((payment) => {
      const found = payments.get(uuid5(`payment:pago:${payment.id}`));
      return (
        found?.cents !== payment.cents || ticketsById.get(found.ticketId)?.saleId !== payment.saleId
      );
    }).length,
    sourceAllocations: source.allocations.length,
    allocationCandidates: mapping,
    allocatedPaymentMismatches: [...allocationAmounts].filter(([id, amount]) => {
      const payment = payments.get(id);
      return !payment || BigInt(payment.cents) !== amount;
    }).length,
    tickets: target.tickets.length,
    ticketLines: target.lines.length,
    plans: target.plans.length,
    stockPosted: target.tickets.filter((ticket) => ticket.postedStock).length,
    linkedInvoices: target.tickets.filter((ticket) => ticket.linkedInvoice).length,
  };
}

async function main() {
  const sourceContainer = process.env.BP_IMPORT_SOURCE_CONTAINER ?? '';
  const sourceDatabase = process.env.BP_IMPORT_SOURCE_DATABASE ?? '';
  const project = process.env.BP_IMPORT_SUPABASE_PROJECT ?? '';
  const snapshot = process.env.BP_IMPORT_SNAPSHOT_DATE ?? '';
  if (
    process.argv.length !== 2 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(sourceContainer) ||
    !/^[a-z][a-z0-9_]*$/.test(sourceDatabase) ||
    !/^[a-z0-9]{20}$/.test(project) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(snapshot)
  )
    throw new Error('invalid preflight configuration');

  const targetUrl = new URL(process.env.SUPABASE_DB_URL ?? '');
  const pooler =
    targetUrl.hostname.endsWith('.pooler.supabase.com') &&
    targetUrl.username.endsWith(`.${project}`);
  if (
    !['postgres:', 'postgresql:'].includes(targetUrl.protocol) ||
    (targetUrl.hostname !== `db.${project}.supabase.co` && !pooler)
  ) {
    throw new Error('target project mismatch');
  }

  const inspection = spawnSync(
    'docker',
    [
      'inspect',
      '--type=container',
      '--format={{.State.Running}}:{{.HostConfig.NetworkMode}}',
      sourceContainer,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  if (inspection.status !== 0 || inspection.stdout.trim() !== 'true:none') {
    throw new Error('source restore must be a running isolated container');
  }
  const restored = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      sourceContainer,
      'psql',
      '-XAtq',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      sourceDatabase,
    ],
    {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      input: `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT jsonb_build_object(
        'sales', (select coalesce(jsonb_agg(jsonb_build_object('id',id_venta::text,'cents',(total_final*100)::bigint::text)), '[]') from public.venta),
        'payments', (select coalesce(jsonb_agg(jsonb_build_object('id',id_pago::text,'saleId',id_venta::text,
          'cents',(monto*100)::bigint::text)), '[]') from public.pago where estado='CONFIRMADO'),
        'allocations', (select coalesce(jsonb_agg(jsonb_build_object('paymentId',a.id_pago::text,
          'saleId',d.id_venta::text,'lineId',a.id_detalle_venta::text,'cents',(a.importe*100)::bigint::text,
          'sameSale',coalesce(p.id_venta=d.id_venta,false))), '[]') from public.asignacion_pago a
          left join public.pago p using(id_pago) left join public.detalle_venta d using(id_detalle_venta)),
        'drafts', (select jsonb_build_object('count', count(*),
          'byDocument', count(*) filter (where (select count(*) from public.paciente p where
            p.numero_documento=b.contenido->'paciente'->>'numero_documento' and
            nullif(btrim(b.contenido->'paciente'->>'numero_documento'),'') is not null and
            p.tipo_documento=b.contenido->'paciente'->>'tipo_documento' and
            nullif(btrim(b.contenido->'paciente'->>'tipo_documento'),'') is not null)=1))
          from public.consulta_borrador b),
        'journalRows', (select count(*) from public.solicitud_comercial),
        'otherAllocations', jsonb_build_object(
          'applications', (select count(*) from public.pago_aplicacion),
          'refundAllocations', (select count(*) from public.asignacion_devolucion),
          'reversals', (select count(*) from public.reversion_pago)),
        'staff', (select count(*) from public.usuario),
        'profilesWithoutAddresses', (select count(*) from public.usuario where position('@' in nombre_usuario)=0)
      );
      SELECT format('SELECT jsonb_object_agg(category,row_count) FROM (%s) inventory',
        string_agg(format('SELECT %L category,count(*) row_count FROM %I.%I',
          schemaname || '.' || tablename,schemaname,tablename),' UNION ALL '))
        FROM pg_catalog.pg_tables WHERE schemaname IN ('public','recepcion_local','cosmiatria_local')
      \\gexec
      ROLLBACK;`,
    },
  );
  if (restored.status !== 0) throw new Error('source read failed');
  const [rows, inventory] = restored.stdout.trim().split('\n');
  if (!rows || !inventory) throw new Error('source inventory incomplete');
  const source = JSON.parse(rows) as Parameters<typeof reconcileHistory>[0] & {
    drafts: { count: number; byDocument: number };
    journalRows: number;
    staff: number;
    profilesWithoutAddresses: number;
    otherAllocations: { applications: number; refundAllocations: number; reversals: number };
  };

  const target = postgres(targetUrl.href, {
    prepare: false,
    max: 1,
    connect_timeout: 10,
    onnotice: () => {},
  });
  try {
    return await target.begin('isolation level repeatable read read only', async (tx) => {
      await tx`set local statement_timeout = '15s'`;
      await tx`select set_config('app.current_org_id', ${ORG}, true)`;
      const [org] = await tx<
        { status: string; kind: string }[]
      >`select status,kind from organizations where id=${ORG}`;
      if (org?.status !== 'active' || org.kind !== 'business')
        throw new Error('target organization mismatch');
      const tickets = await tx<TargetTicket[]>`select id, metadata->'import'->>'venta' "saleId",
        (total*100)::bigint::text cents, stock_entry_id is not null "postedStock",
        invoice_provider_ref is not null "linkedInvoice"
        from pos_tickets where org_id=${ORG} and metadata->'import'->>'source'='bp'`;
      const payments = await tx<
        TargetPayment[]
      >`select id,ticket_id "ticketId",(amount*100)::bigint::text cents
        from pos_payments where org_id=${ORG} and metadata->'import'->>'source'='bp'`;
      const lines = await tx<TargetLine[]>`select l.id,l.ticket_id "ticketId",l.plan_id "planId"
        from pos_ticket_lines l join pos_tickets t on t.id=l.ticket_id and t.org_id=l.org_id
        where l.org_id=${ORG} and t.metadata->'import'->>'source'='bp'`;
      const plans = await tx<
        TargetPlan[]
      >`select distinct p.id,(p.total_amount*100)::bigint::text cents
        from pos_payment_plans p where p.org_id=${ORG} and p.id=any(${tx.array(source.sales.map((s) => uuid5(`plan:venta:${s.id}`)))}::uuid[])`;
      const [destination] = await tx`select
        (select count(*)::int from parties where org_id=${ORG} and metadata->'import'->>'source'='bp') parties,
        (select count(*)::int from crm_contacts where org_id=${ORG} and custom_fields->'_import'->>'source'='bp') contacts,
        (select count(*)::int from fin_products where org_id=${ORG} and metadata->'import'->>'source'='bp') products,
        (select count(*)::int from sched_event_types where org_id=${ORG} and metadata->'import'->>'source'='bp') event_types,
        (select count(*)::int from sched_resources where org_id=${ORG} and metadata->'import'->>'source'='bp') resources,
        (select count(*)::int from hr_employees where org_id=${ORG} and metadata->'import'->>'source'='bp') employees,
        (select count(*)::int from sales_orders where org_id=${ORG} and metadata->'import'->>'source'='bp') sales_orders,
        (select count(*)::int from files f join attachment_links l on l.org_id=${ORG}
          and l.file_id=f.id and l.object_type='crm_contact' join attachment_file_state a on a.org_id=${ORG} and a.file_id=f.id
          where f.tenant_id=${ORG} and f.file_name=${fileNameFor(snapshot)}) archive_files`;
      return {
        snapshot,
        sourceTables: JSON.parse(inventory) as Record<string, number>,
        destination,
        ...reconcileHistory(source, { tickets, payments, lines, plans }),
        sourceDrafts: source.drafts,
        sourceOtherAllocationEvents: source.otherAllocations,
        sourceRequestJournalRows: source.journalRows,
        sourceStaff: source.staff,
        sourceStaffWithoutEmailShapedUsernames: source.profilesWithoutAddresses,
      };
    });
  } finally {
    await target.end();
  }
}

// Run with `bun --env-file=<private file> scripts/bp-cutover-preflight.ts`.
// Set SUPABASE_DB_URL, BP_IMPORT_SUPABASE_PROJECT, BP_IMPORT_SNAPSHOT_DATE,
// BP_IMPORT_SOURCE_DATABASE, and BP_IMPORT_SOURCE_CONTAINER in the env file.
// Use a restored source container created with --network none. Stdout is aggregate JSON.
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(), null, 2));
  } catch {
    console.error(
      'Clinic import preflight failed. Check the env configuration, isolated source restore and target access.',
    );
    process.exitCode = 1;
  }
}
