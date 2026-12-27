/**
 * Bellezas Peruanas import (Kip item 206, phase A): their clinic app's
 * NON-CLINICAL data into the BP Hub org — patients, catalog + current price,
 * staff, sales/payments, open balances, sessions, treatment-plan items and past
 * commercial follow-ups. Clinical tables (consults, antecedentes, exams,
 * diagnoses, controls' notes) are never read.
 *
 * Owner-run only, never wired into CI or app code.
 *
 *   bun scripts/bp-import.ts --source <url of a restored BP dump> --actor <profile uuid>            # dry run
 *   bun scripts/bp-import.ts --source <url> --actor <profile uuid> --apply                          # write
 *
 * Target = SUPABASE_DB_URL. Writes only org ORG below, in one transaction, and
 * asserts the per-sale reconciliation before COMMIT.
 *
 * Idempotent and re-runnable for the cutover delta: every row id is a UUIDv5 of
 * (org, their table, their id), so a second run inserts only what is new. Every
 * row carries `metadata.import = { source: 'bp', table, id }` (crm contacts:
 * `custom_fields._import`), which the POS honours: no SUNAT emission and no
 * stock posting for an imported ticket. Rows are inserted directly, so no stock,
 * reminder, funnel or hub event fires.
 *
 * Health data (Ley 29733): the report prints ids, counts and amounts only.
 */
import postgres from 'postgres';
import { createHash } from 'node:crypto';
import { uniqueCodeFrom } from '../src/lib/catalog/code';

export const ORG = '613e6475-7c2f-4382-8fe1-b4586f9ee44f';
const ORG_SLUG = 'bellezas-peruanas';
const SOURCE = 'bp';
const EVENT_LENGTH_MINUTES = 30; // scheduling-catalog-sync FALLBACK_LENGTH_MINUTES

// Copies of scheduling-catalog-sync's slug helpers: that module pulls in the app's
// database client, which a standalone script cannot load.
const slugify = (name: string) =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
function nextAvailableSlug(base: string, taken: ReadonlySet<string>): string {
  const safeBase = base || 'service';
  if (!taken.has(safeBase)) return safeBase;
  for (let n = 2; ; n++) if (!taken.has(`${safeBase}-${n}`)) return `${safeBase}-${n}`;
}

// ---------------------------------------------------------------------------
// Source rows (only the columns we import)
// ---------------------------------------------------------------------------

export interface Src {
  pacientes: Array<{
    id_paciente: number;
    tipo_documento: string | null;
    numero_documento: string | null;
    nombres: string | null;
    apellidos: string | null;
    sexo: string | null;
    fecha_nacimiento: string | null;
    fecha_registro: Date | null;
    estado: string | null;
    codigo_carpeta: string | null;
    codigo_fisico: string | null;
    ubicacion_fisica: string | null;
  }>;
  tratamientos: Array<{
    id_tratamiento: number;
    nombre: string;
    categoria: string | null;
    estado: string | null;
    tipo_item: string;
    requiere_evaluacion_medica: boolean | null;
    precio: string | null;
    precio_desde: string | null;
  }>;
  usuarios: Array<{
    id_usuario: number;
    nombre_usuario: string | null;
    rol: string | null;
    estado: string | null;
    nombres: string | null;
    apellidos: string | null;
    id_medico: number | null;
    colegiatura: string | null;
    tipo_profesional: string | null;
  }>;
  ventas: Array<{
    id_venta: number;
    id_paciente: number | null;
    id_usuario: number | null;
    fecha_venta: Date;
    total_final: string;
    estado: string;
    origen_registro: string | null;
  }>;
  detalles: Array<{
    id_detalle_venta: number;
    id_venta: number;
    id_tratamiento: number | null;
    cantidad: number;
    precio_lista: string;
    monto_descuento: string;
    precio_final: string;
    descuento: string | null;
    estado_vinculo: string | null;
  }>;
  pagos: Array<{
    id_pago: number;
    id_venta: number;
    forma_pago: string;
    monto: string;
    fecha_hora: Date;
    numero_operacion: string | null;
    estado: string;
  }>;
  /** Their payment accounts, used or not (each BT / Leiva one becomes a BP method). */
  formasPago?: Array<{ nombre: string }>;
  realizaciones: Array<{
    id_realizacion: number;
    id_detalle_venta: number | null;
    fecha_hora_realizacion: Date | null;
    numero_sesion: number | null;
  }>;
  planItems: Array<{
    kind: 'plan_tratamiento' | 'closer_item';
    id: number;
    id_plan: number;
    id_paciente: number | null;
    id_tratamiento: number;
    precio_referencia: string | null;
    estado: string;
    fecha_creacion: Date | null;
    fecha_decision: Date | null;
    motivo_no_aceptacion: string | null;
    id_detalle_venta: number | null;
  }>;
  seguimientos: Array<{
    id_seguimiento: number;
    id_paciente: number | null;
    fecha_contacto: Date | null;
    canal: string | null;
    estado: string | null;
    resultado: string | null;
    nota_comercial: string | null;
  }>;
}

/** What already exists in the target org (ids, codes, slugs). */
export interface Existing {
  ids: Set<string>;
  productCodes: string[];
  eventSlugs: string[];
  categories: string[];
  /** Plans already imported, by venta id (a sale imported as a plan stays a plan). */
  planVentas: Set<number>;
  /** Stored fingerprints of imported tickets, by ticket id. */
  fingerprints: Map<string, string>;
  /** Method of each already-imported payment, by payment id. */
  paymentMethods: Map<string, string>;
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

/** RFC 4122 v5 over (org, name): the same source row always gets the same id. */
export function uuid5(name: string): string {
  const h = createHash('sha1').update(`${ORG}:${SOURCE}:${name}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const cents = (v: string | number | null | undefined): number =>
  Math.round(Number(v ?? 0) * 100);
const money = (c: number): string => (c / 100).toFixed(2);
const marker = (table: string, id: number | string) => ({ source: SOURCE, table, id });
const fullName = (a: string | null, b: string | null) =>
  [a, b]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' ') || null;

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** The hub default method a payment account belongs to (cash, card, yape, plin, transfer). */
export function baseMethodFor(formaPago: string): string {
  const f = plain(formaPago);
  if (f.startsWith('efectivo')) return 'cash';
  if (f.startsWith('yape')) return 'yape';
  if (f.startsWith('plin')) return 'plin';
  if (f.startsWith('tarjeta') || f.startsWith('mercado pago')) return 'card';
  // Transfers, and their "Medio de pago de prueba" (flagged in the report).
  return 'transfer';
}

/** Owner decision (item 206): each BT / Leiva account is its own BP payment method,
 *  id = the account name slug (`yape-bt`, `tarjeta-credito-bt`, …). Any other
 *  account uses the hub default method. */
export function methodFor(formaPago: string): string {
  return /\b(bt|leiva)\b/.test(plain(formaPago))
    ? slugify(plain(formaPago))
    : baseMethodFor(formaPago);
}

/** The BP payment methods for their BT / Leiva accounts, in the pos_settings shape. */
export function accountMethods(names: readonly string[]): Row[] {
  const out = new Map<string, Row>();
  for (const name of names) {
    const id = methodFor(name);
    if (id === baseMethodFor(name) || out.has(id)) continue;
    out.set(id, {
      id,
      label: name.trim(),
      enabled: true,
      takesTendered: baseMethodFor(name) === 'cash',
      drawsOnCredit: false,
      requiresCreditDecision: false,
    });
  }
  return [...out.values()];
}

/** DEFAULT_POS_SETTINGS.methods (src/server/services/pos/settings.ts), which BP uses
 *  while it has no pos_settings row. Copied: that module loads the app's database client. */
const DEFAULT_METHODS: Row[] = [
  ['cash', 'Efectivo'],
  ['card', 'Tarjeta'],
  ['yape', 'Yape'],
  ['plin', 'Plin'],
  ['transfer', 'Transferencia'],
].map(([id, label]) => ({
  id,
  label,
  enabled: true,
  takesTendered: id === 'cash',
  drawsOnCredit: false,
  requiresCreditDecision: false,
}));

type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;

export interface SaleRecon {
  venta: number;
  estado: string;
  mode: 'sale' | 'plan' | 'skipped';
  srcTotal: number;
  srcPaid: number;
  hubTotal: number;
  hubPaid: number;
  hubBalance: number;
  ok: boolean;
  note?: string;
}

export interface Plan {
  tables: Tables;
  /** BP payment methods for their BT / Leiva accounts (merged into pos_settings). */
  methods: Row[];
  warnings: string[];
  drift: string[];
}

const CATEGORY_COLOR = '#6b7280';
const PROPS = {
  sexo: { label: 'Sexo', rules: { type: 'select', options: [] as Row[] } },
  carpeta: { label: 'Código de carpeta', rules: { type: 'text', maxLength: 120 } },
  ubicacion: { label: 'Ubicación física', rules: { type: 'text', maxLength: 120 } },
} as const;
const SEX_OPTIONS: Record<string, { label: string; color: string }> = {
  F: { label: 'Femenino', color: '#ec4899' },
  M: { label: 'Masculino', color: '#3b82f6' },
};

export function buildPlan(src: Src, ex: Existing, actor: string): Plan {
  const t: Tables = {};
  const warnings: string[] = [];
  const drift: string[] = [];
  const add = (table: string, row: Row) => (t[table] ??= []).push(row);

  // ---- patients → parties + crm_contacts (+ custom properties) ----
  const partyOf = new Map<number, string>();
  const contactOf = new Map<number, string>();
  const nameOf = new Map<number, string | null>();
  const sexOptionId = (s: string) => uuid5(`property_option:sexo:${s}`);
  const propId = (k: keyof typeof PROPS) => uuid5(`property:${k}`);
  for (const [k, p] of Object.entries(PROPS) as Array<
    [keyof typeof PROPS, (typeof PROPS)[keyof typeof PROPS]]
  >) {
    const rules =
      k === 'sexo'
        ? {
            type: 'select',
            options: Object.entries(SEX_OPTIONS).map(([code, o]) => ({
              id: sexOptionId(code),
              label: o.label,
              color: o.color,
              archivedAt: null,
            })),
          }
        : p.rules;
    add('app_table_properties', {
      id: propId(k),
      org_id: ORG,
      table_id: 'crm.customers',
      label: p.label,
      rules,
      created_by: actor,
      updated_by: actor,
    });
  }
  for (const p of src.pacientes) {
    const party = uuid5(`party:paciente:${p.id_paciente}`);
    const contact = uuid5(`contact:paciente:${p.id_paciente}`);
    const name = fullName(p.nombres, p.apellidos);
    partyOf.set(p.id_paciente, party);
    contactOf.set(p.id_paciente, contact);
    nameOf.set(p.id_paciente, name);
    add('parties', {
      id: party,
      org_id: ORG,
      type: 'person',
      name,
      doc_type: p.tipo_documento?.trim() || null,
      doc_number: p.numero_documento?.trim() || null,
      dob: p.fecha_nacimiento,
      metadata: { import: marker('paciente', p.id_paciente), status: p.estado },
      created_at: p.fecha_registro ?? new Date(),
    });
    add('crm_contacts', {
      id: contact,
      org_id: ORG,
      display_name: name,
      party_id: party,
      source: 'import',
      custom_fields: { _import: marker('paciente', p.id_paciente) },
      created_at: p.fecha_registro ?? new Date(),
    });
    const value = (k: keyof typeof PROPS, v: unknown) =>
      add('app_table_property_values', {
        org_id: ORG,
        property_id: propId(k),
        record_id: contact,
        value: v,
        created_by: actor,
        updated_by: actor,
      });
    const sex = p.sexo?.trim().toUpperCase();
    if (sex && SEX_OPTIONS[sex]) value('sexo', sexOptionId(sex));
    else if (sex) warnings.push(`paciente ${p.id_paciente}: unknown sexo code, not set`);
    if (p.codigo_carpeta?.trim()) value('carpeta', p.codigo_carpeta.trim());
    const where = [p.codigo_fisico, p.ubicacion_fisica].map((s) => s?.trim()).filter(Boolean);
    if (where.length) value('ubicacion', where.join(' · '));
  }

  // ---- staff → sched_resources (professionals) + hr_employees ----
  const resources: string[] = [];
  for (const u of src.usuarios) {
    const resourceId = u.id_medico == null ? null : uuid5(`resource:medico:${u.id_medico}`);
    const name = fullName(u.nombres, u.apellidos) ?? u.nombre_usuario ?? `Usuario ${u.id_usuario}`;
    const active = (u.estado ?? 'ACTIVO') === 'ACTIVO';
    const staff = {
      username: u.nombre_usuario,
      role: u.rol,
      colegiatura: u.colegiatura,
      professionalType: u.tipo_profesional,
    };
    if (resourceId) {
      resources.push(resourceId);
      add('sched_resources', {
        id: resourceId,
        org_id: ORG,
        kind: 'staff',
        name,
        active,
        metadata: { import: marker('medico', u.id_medico!), ...staff },
      });
    }
    add('hr_employees', {
      id: uuid5(`employee:usuario:${u.id_usuario}`),
      org_id: ORG,
      resource_id: resourceId,
      name,
      designation: u.rol,
      status: active ? 'active' : 'inactive',
      metadata: { import: marker('usuario', u.id_usuario), ...staff },
    });
  }

  // ---- catalog → fin_products (+ categories, + one event type per service) ----
  const productOf = new Map<number, { id: string; name: string; kind: string }>();
  const codes = [...ex.productCodes];
  const slugs = new Set(ex.eventSlugs);
  const categories = new Set(ex.categories);
  for (const tr of src.tratamientos) {
    const id = uuid5(`product:tratamiento:${tr.id_tratamiento}`);
    const kind = tr.tipo_item === 'PRODUCTO' ? 'product' : 'service';
    productOf.set(tr.id_tratamiento, { id, name: tr.nombre, kind });
    // An already-imported product keeps its row (skipped by id), so its code/slug here are unused.
    const category = tr.categoria?.trim() || null;
    if (category && !categories.has(category)) {
      categories.add(category);
      add('fin_product_categories', {
        id: uuid5(`category:${category}`),
        org_id: ORG,
        name: category,
        color: CATEGORY_COLOR,
      });
    }
    const code = uniqueCodeFrom(tr.nombre, codes) || `BP${tr.id_tratamiento}`;
    codes.push(code);
    const active = (tr.estado ?? 'ACTIVO') === 'ACTIVO';
    if (tr.precio == null) warnings.push(`tratamiento ${tr.id_tratamiento}: no current price`);
    add('fin_products', {
      id,
      org_id: ORG,
      code,
      name: tr.nombre,
      category,
      unit_price: tr.precio,
      active,
      kind,
      metadata: {
        import: marker('tratamiento', tr.id_tratamiento),
        itemType: tr.tipo_item,
        requiresMedicalEvaluation: Boolean(tr.requiere_evaluacion_medica),
        priceSince: tr.precio_desde,
      },
    });
    if (kind === 'service') {
      const eventType = uuid5(`event_type:tratamiento:${tr.id_tratamiento}`);
      const slug = nextAvailableSlug(slugify(tr.nombre), slugs);
      slugs.add(slug);
      add('sched_event_types', {
        id: eventType,
        org_id: ORG,
        slug,
        title: tr.nombre,
        length: EVENT_LENGTH_MINUTES,
        product_id: id,
        active,
        // Owner decision (item 206): BP services are not bookable online.
        public: false,
        metadata: {
          import: marker('tratamiento', tr.id_tratamiento),
          importVisibility: 'private',
        },
      });
      // Same assignee rule as scheduling-catalog-sync for an org with no event types yet.
      for (const resourceId of resources)
        add('sched_event_type_resources', {
          org_id: ORG,
          event_type_id: eventType,
          resource_id: resourceId,
        });
    }
  }

  // ---- sales + payments → tickets in one closed import shift / payment plans ----
  const shiftId = uuid5('shift:import');
  const ticketOfLine = new Map<number, { ticket: string; line: string; total: number; at: Date }>();
  const linesByVenta = group(src.detalles, (d) => d.id_venta);
  const pagosByVenta = group(src.pagos, (p) => p.id_venta);
  const client = (v: { id_paciente: number | null }) =>
    v.id_paciente == null
      ? { party_id: null, crm_contact_id: null, customer_name: null }
      : {
          party_id: partyOf.get(v.id_paciente) ?? null,
          crm_contact_id: contactOf.get(v.id_paciente) ?? null,
          customer_name: nameOf.get(v.id_paciente) ?? null,
        };
  for (const v of src.ventas) {
    const lines = (linesByVenta.get(v.id_venta) ?? []).filter((d) => {
      if ((d.estado_vinculo ?? 'ACTIVO') === 'ACTIVO') return true;
      warnings.push(`detalle_venta ${d.id_detalle_venta}: line ${d.estado_vinculo}, not imported`);
      return false;
    });
    const pagos = (pagosByVenta.get(v.id_venta) ?? []).filter((p) => {
      if (p.estado === 'CONFIRMADO') return true;
      warnings.push(`pago ${p.id_pago}: ${p.estado}, not imported`);
      return false;
    });
    if (v.estado === 'ANULADA' || !lines.length) {
      warnings.push(
        `venta ${v.id_venta}: ${v.estado === 'ANULADA' ? 'ANULADA' : 'no active lines'}, not imported`,
      );
      continue;
    }
    if (v.id_paciente == null) warnings.push(`venta ${v.id_venta}: no patient resolved`);
    const total = cents(v.total_final);
    const paid = pagos.reduce((s, p) => s + cents(p.monto), 0);
    const lineSum = lines.reduce((s, d) => s + cents(d.precio_final), 0);
    if (lineSum !== total)
      warnings.push(
        `venta ${v.id_venta}: lines sum ${money(lineSum)} ≠ total_final ${money(total)}`,
      );
    const who = client(v);
    const product = (d: (typeof lines)[number]) =>
      d.id_tratamiento == null ? null : (productOf.get(d.id_tratamiento) ?? null);
    // A sale keeps the shape of its first import: a paid ticket never turns into a plan.
    const saleTicket = uuid5(`ticket:venta:${v.id_venta}`);
    const asPlan =
      ex.planVentas.has(v.id_venta) ||
      (!ex.ids.has(saleTicket) && (v.estado !== 'PAGADA' || paid !== total));
    const payment = (p: (typeof pagos)[number], ticket: string) =>
      add('pos_payments', {
        id: uuid5(`payment:pago:${p.id_pago}`),
        org_id: ORG,
        ticket_id: ticket,
        shift_id: shiftId,
        method: methodFor(p.forma_pago),
        amount: p.monto,
        paid_at: p.fecha_hora,
        metadata: {
          import: marker('pago', p.id_pago),
          paymentMethodName: p.forma_pago,
          ...(p.numero_operacion ? { operationNumber: p.numero_operacion } : {}),
        },
      });
    const ticketBase = (id: string, at: Date, amount: number, meta: Row) => ({
      id,
      org_id: ORG,
      shift_id: shiftId,
      ...who,
      status: 'submitted',
      subtotal: money(amount),
      discount: '0.00',
      total: money(amount),
      currency: 'PEN',
      submitted_at: at,
      metadata: meta,
    });

    if (!asPlan) {
      const ticket = saleTicket;
      const fingerprint = fingerprintOf(v, lines, pagos);
      const stored = ex.fingerprints.get(ticket);
      if (stored && stored !== fingerprint)
        drift.push(
          `venta ${v.id_venta}: changed in their app since import (ticket ${ticket}); not re-imported`,
        );
      add(
        'pos_tickets',
        ticketBase(ticket, v.fecha_venta, lineSum, {
          import: { ...marker('venta', v.id_venta), venta: v.id_venta },
          fingerprint,
          soldBy: v.id_usuario,
          origin: v.origen_registro,
          lineDiscounts: lines
            .filter((d) => cents(d.monto_descuento) > 0)
            .map((d) => ({
              line: d.id_detalle_venta,
              type: d.descuento,
              amount: d.monto_descuento,
            })),
        }),
      );
      lines.forEach((d, i) => {
        const p = product(d);
        const lineId = uuid5(`line:detalle_venta:${d.id_detalle_venta}`);
        ticketOfLine.set(d.id_detalle_venta, {
          ticket,
          line: lineId,
          total: cents(d.precio_final),
          at: v.fecha_venta,
        });
        add('pos_ticket_lines', {
          id: lineId,
          org_id: ORG,
          ticket_id: ticket,
          kind: p?.kind ?? 'service',
          fin_product_id: p?.id ?? null,
          description: p?.name ?? 'Venta histórica sin tratamiento registrado',
          qty: String(d.cantidad),
          unit_price: d.precio_lista,
          discount: d.monto_descuento,
          total: d.precio_final,
          line_no: i,
        });
      });
      for (const p of pagos) payment(p, ticket);
      continue;
    }

    // Open balance: one plan for the sale, one fully-paid instalment ticket per payment.
    const planId = uuid5(`plan:venta:${v.id_venta}`);
    const single = lines.length === 1 ? product(lines[0]) : null;
    const title = single?.name ?? `Venta ${v.id_venta} (app BP)`;
    const lastPaid = pagos.reduce<Date | null>(
      (m, p) => (!m || p.fecha_hora > m ? p.fecha_hora : m),
      null,
    );
    add('pos_payment_plans', {
      id: planId,
      org_id: ORG,
      ...{ party_id: who.party_id, crm_contact_id: who.crm_contact_id },
      title,
      total_amount: v.total_final,
      currency: 'PEN',
      status: paid >= total ? 'settled' : 'open',
      settled_at: paid >= total ? lastPaid : null,
      product_id: single?.id ?? null,
      note: `Importado de la app BP (venta ${v.id_venta})`,
      created_at: v.fecha_venta,
    });
    for (const p of pagos) {
      const ticket = uuid5(`ticket:pago:${p.id_pago}`);
      add(
        'pos_tickets',
        ticketBase(ticket, p.fecha_hora, cents(p.monto), {
          import: { ...marker('pago', p.id_pago), venta: v.id_venta },
          soldBy: v.id_usuario,
        }),
      );
      add('pos_ticket_lines', {
        id: uuid5(`line:pago:${p.id_pago}`),
        org_id: ORG,
        ticket_id: ticket,
        kind: 'service',
        fin_product_id: null,
        description: title,
        qty: '1',
        unit_price: p.monto,
        discount: '0',
        total: p.monto,
        line_no: 0,
        plan_id: planId,
      });
      payment(p, ticket);
    }
  }
  const shiftPayments = t.pos_payments ?? [];
  const byMethod: Record<string, number> = {};
  for (const p of shiftPayments)
    byMethod[p.method as string] = (byMethod[p.method as string] ?? 0) + cents(p.amount as string);
  const perMethod = Object.fromEntries(Object.entries(byMethod).map(([m, c]) => [m, c / 100]));
  const dates = shiftPayments
    .map((p) => p.paid_at as Date)
    .concat((t.pos_tickets ?? []).map((r) => r.submitted_at as Date));
  const minAt = dates.reduce<Date | null>((m, d) => (!m || d < m ? d : m), null);
  const maxAt = dates.reduce<Date | null>((m, d) => (!m || d > m ? d : m), null);
  if (minAt)
    t.pos_shifts = [
      {
        id: shiftId,
        org_id: ORG,
        status: 'closed',
        opened_at: minAt,
        closed_at: maxAt,
        opening_float: {},
        expected: perMethod,
        counted: perMethod,
        note: 'Turno de importación (app BP): ventas y pagos históricos, sin emisión SUNAT ni stock',
        created_at: minAt,
      },
    ];

  // ---- sessions done → package grants + redemptions ----
  const realByLine = group(
    src.realizaciones.filter((r) => {
      if (r.id_detalle_venta != null) return true;
      warnings.push(
        `tratamiento_realizado ${r.id_realizacion}: not linked to a sale line, not imported`,
      );
      return false;
    }),
    (r) => r.id_detalle_venta!,
  );
  for (const [lineNo, reals] of realByLine) {
    const sold = ticketOfLine.get(lineNo);
    const d = src.detalles.find((x) => x.id_detalle_venta === lineNo);
    const p = d?.id_tratamiento == null ? null : productOf.get(d.id_tratamiento);
    if (!sold || !p || !d) {
      warnings.push(
        `detalle_venta ${lineNo}: ${reals.length} session(s) on a line without a sale ticket or product, not imported`,
      );
      continue;
    }
    const v = src.ventas.find((x) => x.id_venta === d.id_venta)!;
    const grant = uuid5(`grant:detalle_venta:${lineNo}`);
    add('pos_package_grants', {
      id: grant,
      org_id: ORG,
      party_id: partyOf.get(v.id_paciente ?? -1) ?? null,
      crm_contact_id: contactOf.get(v.id_paciente ?? -1) ?? null,
      source_ticket_id: sold.ticket,
      source_line_id: sold.line,
      package_product_id: p.id,
      service_product_id: p.id,
      // Their app has no session count per treatment: the grant holds the sessions done.
      sessions_total: reals.length,
      unit_value: money(Math.floor(sold.total / reals.length)),
      status: 'active',
      created_at: sold.at,
    });
    for (const r of reals)
      add('pos_package_redemptions', {
        id: uuid5(`redemption:tratamiento_realizado:${r.id_realizacion}`),
        org_id: ORG,
        grant_id: grant,
        redeemed_at: r.fecha_hora_realizacion ?? sold.at,
      });
  }

  // ---- treatment-plan items → sales_orders ----
  const eventTypeOf = (trat: number) =>
    productOf.get(trat)?.kind === 'service' ? uuid5(`event_type:tratamiento:${trat}`) : null;
  for (const it of src.planItems) {
    const p = productOf.get(it.id_tratamiento);
    const status =
      it.estado === 'ACEPTADO' ? 'confirmed' : it.estado === 'RECHAZADO' ? 'cancelled' : 'draft';
    const sold = it.id_detalle_venta == null ? undefined : ticketOfLine.get(it.id_detalle_venta);
    add('sales_orders', {
      id: uuid5(`sales_order:${it.kind}:${it.id}`),
      org_id: ORG,
      party_id: it.id_paciente == null ? null : partyOf.get(it.id_paciente),
      crm_contact_id: it.id_paciente == null ? null : contactOf.get(it.id_paciente),
      customer_name: it.id_paciente == null ? null : nameOf.get(it.id_paciente),
      event_type_id: eventTypeOf(it.id_tratamiento),
      product_id: p?.id ?? null,
      description: p?.name ?? null,
      quantity: '1',
      unit_price: it.precio_referencia,
      total: it.precio_referencia,
      currency: 'PEN',
      status,
      metadata: {
        import: marker(it.kind, it.id),
        plan: it.id_plan,
        theirStatus: it.estado,
        ...(it.fecha_decision ? { decidedAt: it.fecha_decision } : {}),
        ...(it.motivo_no_aceptacion ? { rejectionReason: it.motivo_no_aceptacion } : {}),
        ...(it.id_detalle_venta ? { saleLine: it.id_detalle_venta } : {}),
        ...(sold ? { ticketId: sold.ticket } : {}),
      },
      created_at: it.fecha_creacion ?? new Date(),
    });
  }

  // ---- past commercial follow-ups → crm_activities ----
  for (const s of src.seguimientos) {
    if (!s.fecha_contacto || s.id_paciente == null) continue; // future ones have no hub home
    add('crm_activities', {
      id: uuid5(`activity:seguimiento:${s.id_seguimiento}`),
      org_id: ORG,
      contact_id: contactOf.get(s.id_paciente),
      kind: 'manual',
      body: s.nota_comercial,
      data: {
        import: marker('seguimiento_comercial', s.id_seguimiento),
        channel: s.canal,
        result: s.resultado,
        status: s.estado,
      },
      occurred_at: s.fecha_contacto,
    });
  }
  const accountNames = [...(src.formasPago ?? []), ...src.pagos].map((f) =>
    'nombre' in f ? f.nombre : f.forma_pago,
  );
  return { tables: t, methods: accountMethods(accountNames), warnings, drift };
}

function fingerprintOf(
  v: Src['ventas'][number],
  lines: Src['detalles'],
  pagos: Src['pagos'],
): string {
  const shape = [
    v.total_final,
    v.estado,
    lines.map((d) => [d.id_detalle_venta, d.id_tratamiento, d.precio_final, d.monto_descuento]),
    pagos.map((p) => [p.id_pago, p.monto, p.forma_pago]),
  ];
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 16);
}

function group<T, K>(rows: T[], key: (r: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const r of rows) (m.get(key(r)) ?? m.set(key(r), []).get(key(r))!).push(r);
  return m;
}

/** Imported payments still on the method an earlier run gave them, to move to the
 *  method this run plans. A payment someone re-assigned since keeps its method. */
export function methodRemaps(
  plan: Plan,
  ex: Existing,
): { moves: Array<{ id: string; from: string; to: string }>; kept: string[] } {
  const moves: Array<{ id: string; from: string; to: string }> = [];
  const kept: string[] = [];
  for (const p of plan.tables.pos_payments ?? []) {
    const id = p.id as string;
    const stored = ex.paymentMethods.get(id);
    const to = p.method as string;
    if (stored === undefined || stored === to) continue;
    const name = (p.metadata as { paymentMethodName: string }).paymentMethodName;
    if (stored === baseMethodFor(name)) moves.push({ id, from: stored, to });
    else kept.push(`payment ${id}: method ${stored} set in the hub, kept (plan ${to})`);
  }
  return { moves, kept };
}

/** Per-sale reconciliation over hub rows (planned or read back). */
export function reconcile(
  src: Src,
  hub: { tickets: Row[]; lines: Row[]; payments: Row[]; plans: Row[] },
): SaleRecon[] {
  return src.ventas.map((v) => {
    const srcTotal = cents(v.total_final);
    const srcPaid = (src.pagos ?? [])
      .filter((p) => p.id_venta === v.id_venta && p.estado === 'CONFIRMADO')
      .reduce((s, p) => s + cents(p.monto), 0);
    const tickets = hub.tickets.filter(
      (t) => (t.metadata as { import?: { venta?: number } }).import?.venta === v.id_venta,
    );
    const ids = new Set(tickets.map((t) => t.id));
    const hubPaid = hub.payments
      .filter((p) => ids.has(p.ticket_id))
      .reduce((s, p) => s + cents(p.amount as string), 0);
    const plan = hub.plans.find((p) => p.id === uuid5(`plan:venta:${v.id_venta}`));
    let hubTotal: number;
    let hubBalance: number;
    let mode: SaleRecon['mode'];
    if (plan) {
      mode = 'plan';
      hubTotal = cents(plan.total_amount as string);
      const planPaid = hub.lines
        .filter((l) => l.plan_id === plan.id && ids.has(l.ticket_id))
        .reduce((s, l) => s + cents(l.total as string), 0);
      hubBalance = hubTotal - planPaid;
    } else if (tickets.length) {
      mode = 'sale';
      hubTotal = tickets.reduce((s, t) => s + cents(t.total as string), 0);
      const lineTotal = hub.lines
        .filter((l) => ids.has(l.ticket_id))
        .reduce((s, l) => s + cents(l.total as string), 0);
      if (lineTotal !== hubTotal) hubTotal = -1; // a ticket whose lines disagree never reconciles
      hubBalance = 0;
    } else {
      mode = 'skipped';
      hubTotal = 0;
      hubBalance = 0;
    }
    const ok = hubTotal === srcTotal && hubPaid === srcPaid && hubBalance === srcTotal - srcPaid;
    return {
      venta: v.id_venta,
      estado: v.estado,
      mode,
      srcTotal,
      srcPaid,
      hubTotal,
      hubPaid,
      hubBalance,
      ok,
    };
  });
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

/** Patient of a plan_trabajo / plan_closer: their consult, or the control's consult. */
const PATIENT_OF = (alias: string) => `(select coalesce(c1.id_paciente, c2.id_paciente)
  from (select 1) _ left join consulta_clinica c1 on c1.id_consulta = ${alias}.id_consulta
  left join control_clinico k on k.id_control = ${alias}.id_control
  left join consulta_clinica c2 on c2.id_consulta = k.id_consulta)`;

export async function loadSource(sql: postgres.Sql): Promise<Src> {
  const q = <T>(text: string) => sql.unsafe(text) as unknown as Promise<T>;
  return {
    pacientes:
      await q(`select p.id_paciente::int, p.tipo_documento, p.numero_documento, p.nombres, p.apellidos,
        p.sexo, p.fecha_nacimiento::text, p.fecha_registro, p.estado,
        h.codigo_carpeta, h.codigo_fisico, h.ubicacion_fisica
      from paciente p left join historia_clinica h on h.id_paciente = p.id_paciente order by 1`),
    tratamientos:
      await q(`select t.id_tratamiento::int, t.nombre, t.categoria, t.estado, t.tipo_item, t.requiere_evaluacion_medica,
        pr.precio::text, pr.fecha_inicio::text as precio_desde
      from tratamiento t left join lateral (select precio, fecha_inicio from precio_tratamiento x
        where x.id_tratamiento = t.id_tratamiento and (x.fecha_fin is null or x.fecha_fin >= current_date)
          and x.fecha_inicio <= current_date order by x.fecha_inicio desc limit 1) pr on true order by 1`),
    usuarios:
      await q(`select u.id_usuario::int, u.nombre_usuario, u.rol, u.estado, u.nombres, u.apellidos, u.id_medico::int,
        m.colegiatura, m.tipo_profesional
      from usuario u left join medico m on m.id_medico = u.id_medico order by 1`),
    ventas:
      await q(`select v.id_venta::int, w.id_paciente::int, v.id_usuario::int, v.fecha_venta, v.total_final::text, v.estado,
        r.origen_registro
      from venta v
      left join lateral (select coalesce(${PATIENT_OF('pt')}, ${PATIENT_OF('pc')}) as id_paciente
        from (select 1) _ left join plan_trabajo pt on pt.id_plan = v.id_plan
        left join plan_closer pc on pc.id_plan_closer = v.id_plan_closer) w on true
      left join hc_ventas_lectura_segura_025 r on r.id_venta = v.id_venta order by 1`),
    detalles:
      await q(`select d.id_detalle_venta::int, d.id_venta::int, coalesce(pt.id_tratamiento, c.id_tratamiento)::int as id_tratamiento,
        d.cantidad, d.precio_lista::text, d.monto_descuento::text, d.precio_final::text, ds.nombre as descuento, d.estado_vinculo
      from detalle_venta d
      left join plan_tratamiento pt on pt.id_plan_tratamiento = d.id_plan_tratamiento
      left join plan_tratamiento_servicio_producto_closer c on c.id_item_closer = d.id_item_closer
      left join descuento ds on ds.id_tipo_descuento = d.id_tipo_descuento order by 2, 1`),
    pagos:
      await q(`select p.id_pago::int, p.id_venta::int, f.nombre as forma_pago, p.monto::text, p.fecha_hora, p.numero_operacion, p.estado
      from pago p join forma_pago f on f.id_forma_pago = p.id_forma_pago order by 1`),
    formasPago: await q(`select nombre from forma_pago order by id_forma_pago`),
    realizaciones:
      await q(`select id_realizacion::int, id_detalle_venta::int, fecha_hora_realizacion, numero_sesion
      from tratamiento_realizado order by 1`),
    planItems:
      await q(`select 'plan_tratamiento' as kind, i.id_plan_tratamiento::int as id, i.id_plan::int, ${PATIENT_OF('w')}::int as id_paciente,
        i.id_tratamiento::int, i.precio_referencia::text, i.estado, w.fecha_creacion, i.fecha_decision, i.motivo_no_aceptacion,
        i.id_detalle_venta::int
      from plan_tratamiento i join plan_trabajo w on w.id_plan = i.id_plan
      union all
      select 'closer_item', i.id_item_closer::int, i.id_plan_closer::int, ${PATIENT_OF('w')}::int,
        i.id_tratamiento::int, i.precio_referencia::text, i.estado, w.fecha_creacion, i.fecha_decision, null, i.id_detalle_venta::int
      from plan_tratamiento_servicio_producto_closer i join plan_closer w on w.id_plan_closer = i.id_plan_closer
      order by 1, 2`),
    seguimientos:
      await q(`select s.id_seguimiento::int, ${PATIENT_OF('w')}::int as id_paciente, s.fecha_contacto, s.canal, s.estado,
        s.resultado, s.nota_comercial
      from seguimiento_comercial s join plan_tratamiento i on i.id_plan_tratamiento = s.id_plan_tratamiento
      join plan_trabajo w on w.id_plan = i.id_plan order by 1`),
  };
}

/** Insert order respects every FK; `key` is the conflict target that makes a re-run a no-op.
 *  Rows that carry an `id` are matched to existing rows by that id. */
const ORDER: Array<[string, string]> = [
  ['app_table_properties', 'org_id, id'],
  ['parties', 'id'],
  ['crm_contacts', 'id'],
  ['app_table_property_values', 'org_id, property_id, record_id'],
  ['sched_resources', 'id'],
  ['hr_employees', 'id'],
  ['fin_product_categories', 'org_id, name'],
  ['fin_products', 'id'],
  ['sched_event_types', 'id'],
  ['sched_event_type_resources', 'event_type_id, resource_id'],
  ['pos_shifts', 'id'],
  ['pos_payment_plans', 'id'],
  ['pos_tickets', 'id'],
  ['pos_ticket_lines', 'id'],
  ['pos_payments', 'id'],
  ['pos_package_grants', 'id'],
  ['pos_package_redemptions', 'id'],
  ['sales_orders', 'id'],
  ['crm_activities', 'id'],
];

const byId = (key: string) => key === 'id' || key === 'org_id, id';

async function readExisting(
  sql: postgres.Sql | postgres.TransactionSql,
  plan: Plan,
): Promise<Existing> {
  const ids = [
    ...new Set(
      ORDER.flatMap(([table]) =>
        (plan.tables[table] ?? []).map((r) => r.id as string).filter(Boolean),
      ),
    ),
  ];
  const found = new Set<string>();
  for (const [table, key] of ORDER) {
    if (!byId(key)) continue;
    const rows =
      await sql`select id::text from ${sql(table)} where org_id = ${ORG} and id = any(${ids}::uuid[])`;
    for (const r of rows) found.add(r.id);
  }
  const [codes, slugs, cats, plans, fps, pays] = await Promise.all([
    sql`select code from fin_products where org_id = ${ORG}`,
    sql`select slug from sched_event_types where org_id = ${ORG}`,
    sql`select name from fin_product_categories where org_id = ${ORG}`,
    sql`select note from pos_payment_plans where org_id = ${ORG} and note like 'Importado de la app BP (venta %)'`,
    sql`select id::text, metadata->>'fingerprint' as fp from pos_tickets where org_id = ${ORG} and metadata->'import'->>'source' = ${SOURCE}`,
    sql`select id::text, method from pos_payments where org_id = ${ORG} and metadata->'import'->>'source' = ${SOURCE}`,
  ]);
  return {
    ids: found,
    productCodes: codes.map((r) => r.code),
    eventSlugs: slugs.map((r) => r.slug),
    categories: cats.map((r) => r.name),
    planVentas: new Set(plans.map((r) => Number(/venta (\d+)/.exec(r.note)![1]))),
    fingerprints: new Map(fps.map((r) => [r.id, r.fp])),
    paymentMethods: new Map(pays.map((r) => [r.id, r.method])),
  };
}

const emptyExisting = (): Existing => ({
  ids: new Set(),
  productCodes: [],
  eventSlugs: [],
  categories: [],
  planVentas: new Set(),
  fingerprints: new Map(),
  paymentMethods: new Map(),
});

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const apply = process.argv.includes('--apply');
  const sourceUrl = arg('--source');
  const actor = arg('--actor');
  const targetUrl = process.env.SUPABASE_DB_URL;
  if (!sourceUrl || !actor || !targetUrl)
    throw new Error(
      'usage: SUPABASE_DB_URL=… bun scripts/bp-import.ts --source <url> --actor <profile uuid> [--apply]',
    );
  const src = postgres(sourceUrl, { max: 1, prepare: false });
  const dst = postgres(targetUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const source = await loadSource(src);
    // One transaction: READ ONLY for the dry run, so planning cannot write; the apply
    // plans and writes in the same snapshot.
    let committed = false;
    await dst.begin(apply ? 'read write' : 'read only', async (tx) => {
      await tx`select set_config('app.current_org_id', ${ORG}, true)`;
      const [org] = await tx`select id, slug from organizations where id = ${ORG}`;
      if (org?.slug !== ORG_SLUG) throw new Error(`target org ${ORG} is not ${ORG_SLUG}`);
      const [{ emission }] =
        await tx`select coalesce((select emission->>'mode' from pos_settings where org_id = ${ORG}), 'off') as emission`;
      if (emission === 'shadow')
        throw new Error('SUNAT emission is on for this org: turn it off before importing history');
      const locks = await tx`select period from pos_period_locks where org_id = ${ORG}`;

      // Codes/slugs must avoid what the org already has; ids come out the same either way.
      const draft = buildPlan(source, emptyExisting(), actor);
      const existing = await readExisting(tx, draft);
      const plan = buildPlan(source, existing, actor);
      const fresh = (table: string, key: string) =>
        (plan.tables[table] ?? []).filter((r) => !byId(key) || !existing.ids.has(r.id as string));

      console.log(
        `# BP import ${apply ? 'APPLY' : 'DRY RUN'} → org ${ORG} (emission ${emission}, period locks ${locks.length})`,
      );
      console.log('table | planned | already present | to insert');
      for (const [table, key] of ORDER) {
        const all = plan.tables[table]?.length ?? 0;
        if (!all) continue;
        const add = fresh(table, key).length;
        console.log(
          `${table} | ${all} | ${byId(key) ? `${all - add} | ${add}` : '? | ≤' + add + ' (duplicates skipped on insert)'}`,
        );
      }
      const planned = {
        tickets: plan.tables.pos_tickets ?? [],
        lines: plan.tables.pos_ticket_lines ?? [],
        payments: plan.tables.pos_payments ?? [],
        plans: plan.tables.pos_payment_plans ?? [],
      };
      printRecon(reconcile(source, planned));
      for (const w of plan.warnings) console.log(`warning: ${w}`);
      for (const d of plan.drift) console.log(`DRIFT: ${d}`);
      const [settings] = await tx`select methods from pos_settings where org_id = ${ORG}`;
      const storedMethods = (settings?.methods as Row[] | string[] | undefined) ?? null;
      const haveIds = new Set(
        (storedMethods ?? DEFAULT_METHODS).map((m) =>
          typeof m === 'string' ? m : (m.id as string),
        ),
      );
      const newMethods = plan.methods.filter((m) => !haveIds.has(m.id as string));
      console.log(
        `pos_settings: ${settings ? 'row present' : 'no row (defaults)'}; methods to add: ${newMethods.map((m) => m.id).join(', ') || 'none'}`,
      );
      const remap = methodRemaps(plan, existing);
      const moveCount = new Map<string, number>();
      for (const m of remap.moves)
        moveCount.set(`${m.from} → ${m.to}`, (moveCount.get(`${m.from} → ${m.to}`) ?? 0) + 1);
      console.log(`payments to re-method: ${remap.moves.length}`);
      for (const [k, n] of moveCount) console.log(`  ${k}: ${n}`);
      for (const k of remap.kept) console.log(`kept: ${k}`);
      const eventIds = (plan.tables.sched_event_types ?? []).map((r) => r.id as string);
      const [{ n: toPrivate }] =
        await tx`select count(*)::int as n from sched_event_types where org_id = ${ORG} and id = any(${eventIds}::uuid[])
          and metadata->>'importVisibility' is null`;
      console.log(`event types to make private: ${toPrivate}`);
      if (!apply) return;

      {
        for (const [table, key] of ORDER) {
          let rows = fresh(table, key);
          if (!rows.length) continue;
          if (table === 'pos_tickets') rows = await withHumanIds(tx, rows, 'POS', 'submitted_at');
          if (table === 'sales_orders') rows = await withHumanIds(tx, rows, 'SO', 'created_at');
          for (const chunk of chunks(rows, 200)) {
            const cols = [...new Set(chunk.flatMap(Object.keys))];
            // Row values are plain JSON-able data; postgres.js's helper types cannot see that.
            const filled = chunk.map((r) =>
              Object.fromEntries(cols.map((c) => [c, r[c] ?? null])),
            ) as unknown as Array<Record<string, postgres.ParameterOrJSON<never>>>;
            await tx`insert into ${tx(table)} ${tx(filled, cols)} on conflict (${tx.unsafe(key)}) do nothing`;
          }
        }
        // BP payment methods: add the missing account methods, never touching the ones BP has.
        if (newMethods.length) {
          if (!storedMethods)
            await tx`insert into pos_settings (org_id, methods) values (${ORG}, ${tx.json([...DEFAULT_METHODS, ...newMethods] as postgres.JSONValue)})`;
          else
            await tx`update pos_settings set methods = ${tx.json([...storedMethods, ...newMethods] as postgres.JSONValue)}, updated_at = now()
              where org_id = ${ORG}`;
        }
        for (const m of remap.moves)
          await tx`update pos_payments set method = ${m.to} where org_id = ${ORG} and id = ${m.id} and method = ${m.from}`;
        // Owner decision: imported services are private, once; a later choice in the hub stands.
        await tx`update sched_event_types set public = false, updated_at = now(),
            metadata = coalesce(metadata, '{}'::jsonb) || '{"importVisibility":"private"}'::jsonb
          where org_id = ${ORG} and id = any(${eventIds}::uuid[]) and metadata->>'importVisibility' is null`;

        // Rows this import owns that a delta changes: the shift's totals and plan status.
        for (const s of plan.tables.pos_shifts ?? [])
          await tx`update pos_shifts set opened_at = ${s.opened_at as Date}, closed_at = ${s.closed_at as Date},
            expected = ${tx.json(s.expected as postgres.JSONValue)}, counted = ${tx.json(s.counted as postgres.JSONValue)}, updated_at = now()
            where org_id = ${ORG} and id = ${s.id as string}`;
        for (const p of plan.tables.pos_payment_plans ?? [])
          await tx`update pos_payment_plans set status = ${p.status as string}, settled_at = ${(p.settled_at as Date | null) ?? null}
            where org_id = ${ORG} and id = ${p.id as string} and status <> 'cancelled' and status <> ${p.status as string}`;

        const ids = (table: string) => (plan.tables[table] ?? []).map((r) => r.id as string);
        const back = {
          tickets:
            await tx`select id::text, total::text, metadata from pos_tickets where org_id = ${ORG} and id = any(${ids('pos_tickets')}::uuid[])`,
          lines:
            await tx`select ticket_id::text, plan_id::text, total::text from pos_ticket_lines where org_id = ${ORG} and id = any(${ids('pos_ticket_lines')}::uuid[])`,
          payments:
            await tx`select ticket_id::text, amount::text from pos_payments where org_id = ${ORG} and id = any(${ids('pos_payments')}::uuid[])`,
          plans:
            await tx`select id::text, total_amount::text from pos_payment_plans where org_id = ${ORG} and id = any(${ids('pos_payment_plans')}::uuid[])`,
        };
        const recon = reconcile(source, back as unknown as typeof planned);
        console.log('## read-back');
        printRecon(recon);
        const bad = recon.filter((r) => r.mode !== 'skipped' && !r.ok);
        if (bad.length)
          throw new Error(
            `reconciliation failed for venta ${bad.map((r) => r.venta).join(', ')}; rolled back`,
          );
        const methodsNow = new Set(
          (
            ((await tx`select methods from pos_settings where org_id = ${ORG}`)[0]?.methods as
              Row[] | undefined) ?? DEFAULT_METHODS
          ).map((m) => (typeof m === 'string' ? m : (m.id as string))),
        );
        const payIds = ids('pos_payments');
        const byMethod =
          await tx`select method, count(*)::int as n, sum(amount)::text as amount from pos_payments
            where org_id = ${ORG} and id = any(${payIds}::uuid[]) group by 1 order by 1`;
        for (const r of byMethod)
          console.log(`read-back payments ${r.method}: ${r.n} / ${r.amount}`);
        const unknown = byMethod.filter((r) => !methodsNow.has(r.method));
        if (unknown.length)
          throw new Error(
            `payments on methods missing from pos_settings: ${unknown.map((r) => r.method).join(', ')}; rolled back`,
          );
        const [{ n: stillPublic }] =
          await tx`select count(*)::int as n from sched_event_types where org_id = ${ORG} and id = any(${eventIds}::uuid[]) and public`;
        console.log(`read-back imported event types still public: ${stillPublic}`);
        for (const [table, key] of ORDER) {
          if (!byId(key) || !plan.tables[table]?.length) continue;
          const [{ n }] =
            await tx`select count(*)::int as n from ${tx(table)} where org_id = ${ORG} and id = any(${ids(table)}::uuid[])`;
          console.log(`read-back ${table}: ${n}/${plan.tables[table].length}`);
          if (n !== plan.tables[table].length)
            throw new Error(
              `${table}: ${n} of ${plan.tables[table].length} rows present; rolled back`,
            );
        }
      }
      committed = true;
    });
    if (committed) console.log('committed');
  } finally {
    await src.end();
    await dst.end();
  }
}

/** Same numbering as the app (naming-series.ts): one org counter per prefix, in date order. */
async function withHumanIds(
  tx: postgres.TransactionSql,
  rows: Row[],
  kind: string,
  dateCol: string,
): Promise<Row[]> {
  const sorted = [...rows].sort((a, b) => +(a[dateCol] as Date) - +(b[dateCol] as Date));
  for (const r of sorted) {
    const prefix = `${kind}-${((r[dateCol] as Date | undefined) ?? new Date()).getFullYear()}-`;
    const [{ n }] =
      await tx`insert into naming_series_counters (org_id, prefix, n) values (${ORG}, ${prefix}, 1)
      on conflict (org_id, prefix) do update set n = naming_series_counters.n + 1, updated_at = now() returning n`;
    r.human_id = prefix + String(n).padStart(5, '0');
  }
  return sorted;
}

function chunks<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

function printRecon(recon: SaleRecon[]) {
  console.log(
    'venta | estado | mode | their total | their paid | hub total | hub paid | hub balance | ok',
  );
  for (const r of recon)
    console.log(
      `${r.venta} | ${r.estado} | ${r.mode} | ${money(r.srcTotal)} | ${money(r.srcPaid)} | ${money(r.hubTotal)} | ${money(r.hubPaid)} | ${money(r.hubBalance)} | ${r.ok ? 'ok' : 'MISMATCH'}`,
    );
  const sum = (f: (r: SaleRecon) => number) => money(recon.reduce((s, r) => s + f(r), 0));
  console.log(
    `TOTAL | | | ${sum((r) => r.srcTotal)} | ${sum((r) => r.srcPaid)} | ${sum((r) => r.hubTotal)} | ${sum((r) => r.hubPaid)} | ${sum((r) => r.hubBalance)} |`,
  );
}

if (import.meta.main) await main();
