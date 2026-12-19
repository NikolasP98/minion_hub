import { describe, expect, it } from 'vitest';
import {
  buildPlan,
  methodFor,
  methodRemaps,
  reconcile,
  uuid5,
  type Existing,
  type Src,
} from './bp-import';

// Synthetic fixture: invented people and amounts, shaped like their tables.
const at = (d: string) => new Date(`${d}T15:00:00Z`);
const src: Src = {
  pacientes: [
    {
      id_paciente: 1,
      tipo_documento: 'DNI',
      numero_documento: '00000001',
      nombres: 'Ana',
      apellidos: 'Prueba',
      sexo: 'F',
      fecha_nacimiento: '1990-01-01',
      fecha_registro: at('2026-10-01'),
      estado: 'ACTIVO',
      codigo_carpeta: 'H-1',
      codigo_fisico: null,
      ubicacion_fisica: null,
    },
    {
      id_paciente: 2,
      tipo_documento: 'CE',
      numero_documento: '00000002',
      nombres: 'Beto',
      apellidos: 'Ficticio',
      sexo: 'X',
      fecha_nacimiento: null,
      fecha_registro: null,
      estado: 'ACTIVO',
      codigo_carpeta: null,
      codigo_fisico: 'A1',
      ubicacion_fisica: 'Estante 2',
    },
  ],
  tratamientos: [
    {
      id_tratamiento: 10,
      nombre: 'Tratamiento Uno',
      categoria: 'TRATAMIENTO',
      estado: 'ACTIVO',
      tipo_item: 'TRATAMIENTO',
      requiere_evaluacion_medica: true,
      precio: '1000.00',
      precio_desde: '2026-01-01',
    },
    {
      id_tratamiento: 11,
      nombre: 'Crema',
      categoria: 'PRODUCTO',
      estado: 'ACTIVO',
      tipo_item: 'PRODUCTO',
      requiere_evaluacion_medica: false,
      precio: null,
      precio_desde: null,
    },
  ],
  usuarios: [
    {
      id_usuario: 5,
      nombre_usuario: 'doc',
      rol: 'MEDICO',
      estado: 'ACTIVO',
      nombres: 'Doc',
      apellidos: 'Prueba',
      id_medico: 7,
      colegiatura: '123',
      tipo_profesional: 'MEDICO',
    },
    {
      id_usuario: 6,
      nombre_usuario: 'caja',
      rol: 'CAJA',
      estado: 'ACTIVO',
      nombres: 'Caja',
      apellidos: null,
      id_medico: null,
      colegiatura: null,
      tipo_profesional: null,
    },
  ],
  ventas: [
    {
      id_venta: 100,
      id_paciente: 1,
      id_usuario: 6,
      fecha_venta: at('2026-11-01'),
      total_final: '1700.00',
      estado: 'PAGADA',
      origen_registro: 'OPERATIVO',
    },
    {
      id_venta: 101,
      id_paciente: 2,
      id_usuario: 6,
      fecha_venta: at('2026-11-02'),
      total_final: '1000.00',
      estado: 'PARCIAL',
      origen_registro: 'OPERATIVO',
    },
    {
      id_venta: 102,
      id_paciente: 2,
      id_usuario: 6,
      fecha_venta: at('2026-11-03'),
      total_final: '500.00',
      estado: 'ANULADA',
      origen_registro: 'OPERATIVO',
    },
  ],
  detalles: [
    {
      id_detalle_venta: 200,
      id_venta: 100,
      id_tratamiento: 10,
      cantidad: 1,
      precio_lista: '1000.00',
      monto_descuento: '100.00',
      precio_final: '900.00',
      descuento: 'LIVE',
      estado_vinculo: 'ACTIVO',
    },
    {
      id_detalle_venta: 201,
      id_venta: 100,
      id_tratamiento: null,
      cantidad: 1,
      precio_lista: '800.00',
      monto_descuento: '0.00',
      precio_final: '800.00',
      descuento: null,
      estado_vinculo: 'ACTIVO',
    },
    {
      id_detalle_venta: 202,
      id_venta: 101,
      id_tratamiento: 10,
      cantidad: 1,
      precio_lista: '1000.00',
      monto_descuento: '0.00',
      precio_final: '1000.00',
      descuento: null,
      estado_vinculo: 'ACTIVO',
    },
    {
      id_detalle_venta: 203,
      id_venta: 102,
      id_tratamiento: 11,
      cantidad: 1,
      precio_lista: '500.00',
      monto_descuento: '0.00',
      precio_final: '500.00',
      descuento: null,
      estado_vinculo: 'ACTIVO',
    },
  ],
  pagos: [
    {
      id_pago: 300,
      id_venta: 100,
      forma_pago: 'Yape BT',
      monto: '1000.00',
      fecha_hora: at('2026-11-01'),
      numero_operacion: 'OP1',
      estado: 'CONFIRMADO',
    },
    {
      id_pago: 301,
      id_venta: 100,
      forma_pago: 'Efectivo (Leiva)',
      monto: '700.00',
      fecha_hora: at('2026-11-01'),
      numero_operacion: null,
      estado: 'CONFIRMADO',
    },
    {
      id_pago: 302,
      id_venta: 101,
      forma_pago: 'Tarjeta (Leiva)',
      monto: '400.00',
      fecha_hora: at('2026-11-02'),
      numero_operacion: null,
      estado: 'CONFIRMADO',
    },
    {
      id_pago: 303,
      id_venta: 101,
      forma_pago: 'Plin Leiva',
      monto: '50.00',
      fecha_hora: at('2026-11-04'),
      numero_operacion: null,
      estado: 'ANULADO',
    },
  ],
  realizaciones: [
    {
      id_realizacion: 400,
      id_detalle_venta: 200,
      fecha_hora_realizacion: at('2026-11-05'),
      numero_sesion: 1,
    },
    {
      id_realizacion: 401,
      id_detalle_venta: 200,
      fecha_hora_realizacion: at('2026-11-12'),
      numero_sesion: 2,
    },
    {
      id_realizacion: 402,
      id_detalle_venta: null,
      fecha_hora_realizacion: at('2026-11-12'),
      numero_sesion: null,
    },
  ],
  planItems: [
    {
      kind: 'plan_tratamiento',
      id: 500,
      id_plan: 50,
      id_paciente: 1,
      id_tratamiento: 10,
      precio_referencia: '1000.00',
      estado: 'ACEPTADO',
      fecha_creacion: at('2026-10-30'),
      fecha_decision: at('2026-11-01'),
      motivo_no_aceptacion: null,
      id_detalle_venta: 200,
    },
    {
      kind: 'plan_tratamiento',
      id: 501,
      id_plan: 50,
      id_paciente: 1,
      id_tratamiento: 11,
      precio_referencia: '500.00',
      estado: 'RECHAZADO',
      fecha_creacion: at('2026-10-30'),
      fecha_decision: at('2026-11-01'),
      motivo_no_aceptacion: 'precio',
      id_detalle_venta: null,
    },
  ],
  seguimientos: [
    {
      id_seguimiento: 600,
      id_paciente: 1,
      fecha_contacto: at('2026-11-20'),
      canal: 'WHATSAPP',
      estado: 'REALIZADO',
      resultado: 'INTERESADO',
      nota_comercial: 'llamar luego',
    },
    {
      id_seguimiento: 601,
      id_paciente: 1,
      fecha_contacto: null,
      canal: 'WHATSAPP',
      estado: 'PROGRAMADO',
      resultado: null,
      nota_comercial: null,
    },
  ],
};
const none = (): Existing => ({
  ids: new Set(),
  productCodes: [],
  eventSlugs: [],
  categories: [],
  planVentas: new Set(),
  fingerprints: new Map(),
  paymentMethods: new Map(),
});
const ACTOR = '00000000-0000-4000-8000-000000000001';
const hub = (t: ReturnType<typeof buildPlan>['tables']) => ({
  tickets: t.pos_tickets ?? [],
  lines: t.pos_ticket_lines ?? [],
  payments: t.pos_payments ?? [],
  plans: t.pos_payment_plans ?? [],
});

describe('bp-import plan', () => {
  it('reconciles every sale: a paid sale is one ticket, an open balance is a plan plus one ticket per payment', () => {
    const plan = buildPlan(src, none(), ACTOR);
    const recon = reconcile(src, hub(plan.tables));
    expect(recon.map((r) => [r.venta, r.mode, r.ok])).toEqual([
      [100, 'sale', true],
      [101, 'plan', true],
      [102, 'skipped', false],
    ]);
    expect(recon[1]).toMatchObject({ hubTotal: 100000, hubPaid: 40000, hubBalance: 60000 });
    // Line discounts stay on the lines; the ticket has no order-level discount.
    const sale = plan.tables.pos_tickets.find((t) => t.id === uuid5('ticket:venta:100'))!;
    expect(sale).toMatchObject({ subtotal: '1700.00', discount: '0.00', total: '1700.00' });
    expect(plan.tables.pos_payment_plans).toEqual([
      expect.objectContaining({
        total_amount: '1000.00',
        status: 'open',
        product_id: uuid5('product:tratamiento:10'),
      }),
    ]);
    expect(plan.warnings).toEqual(
      expect.arrayContaining([
        'pago 303: ANULADO, not imported',
        'venta 102: ANULADA, not imported',
        'tratamiento_realizado 402: not linked to a sale line, not imported',
        'paciente 2: unknown sexo code, not set',
      ]),
    );
  });

  it('marks every row it writes and closes the import shift on the payment totals', () => {
    const { tables } = buildPlan(src, none(), ACTOR);
    for (const table of [
      'parties',
      'fin_products',
      'pos_tickets',
      'pos_payments',
      'sales_orders',
      'hr_employees',
    ])
      for (const row of tables[table])
        expect((row.metadata as { import: { source: string } }).import.source).toBe('bp');
    expect(
      tables.crm_contacts.every((c) => (c.custom_fields as { _import?: unknown })._import),
    ).toBe(true);
    expect(tables.pos_shifts[0]).toMatchObject({
      status: 'closed',
      expected: { 'yape-bt': 1000, 'efectivo-leiva': 700, 'tarjeta-leiva': 400 },
    });
    expect(tables.pos_package_grants).toEqual([
      expect.objectContaining({ sessions_total: 2, unit_value: '450.00' }),
    ]);
    expect(tables.pos_package_redemptions).toHaveLength(2);
    expect(tables.sched_event_types).toHaveLength(1); // the product gets no event type
    expect(tables.sched_event_types[0]).toMatchObject({ public: false });
    expect(tables.sales_orders.map((o) => o.status)).toEqual(['confirmed', 'cancelled']);
    expect(tables.crm_activities).toHaveLength(1); // only a contact that happened
  });

  it('is deterministic, and a sale imported as a plan stays a plan once paid in full', () => {
    const ids = (t: ReturnType<typeof buildPlan>['tables']) =>
      Object.values(t).flatMap((rows) => rows.map((r) => r.id ?? r.record_id ?? r.event_type_id));
    expect(ids(buildPlan(src, none(), ACTOR).tables)).toEqual(
      ids(buildPlan(src, none(), ACTOR).tables),
    );
    const paid: Src = {
      ...src,
      ventas: src.ventas.map((v) => (v.id_venta === 101 ? { ...v, estado: 'PAGADA' } : v)),
      pagos: [
        ...src.pagos,
        {
          id_pago: 304,
          id_venta: 101,
          forma_pago: 'Transferencia BT',
          monto: '600.00',
          fecha_hora: at('2026-12-01'),
          numero_operacion: null,
          estado: 'CONFIRMADO',
        },
      ],
    };
    const delta = buildPlan(paid, { ...none(), planVentas: new Set([101]) }, ACTOR);
    expect(delta.tables.pos_payment_plans[0]).toMatchObject({ status: 'settled' });
    expect(reconcile(paid, hub(delta.tables)).find((r) => r.venta === 101)).toMatchObject({
      mode: 'plan',
      ok: true,
      hubBalance: 0,
    });
  });

  it('reports a paid sale that changed in their app after it was imported', () => {
    const first = buildPlan(src, none(), ACTOR);
    const ticket = uuid5('ticket:venta:100');
    const fp = first.tables.pos_tickets.find((t) => t.id === ticket)!.metadata as {
      fingerprint: string;
    };
    const changed: Src = {
      ...src,
      ventas: src.ventas.map((v) => (v.id_venta === 100 ? { ...v, total_final: '1600.00' } : v)),
    };
    const again = buildPlan(
      changed,
      { ...none(), ids: new Set([ticket]), fingerprints: new Map([[ticket, fp.fingerprint]]) },
      ACTOR,
    );
    expect(again.drift).toEqual([
      `venta 100: changed in their app since import (ticket ${ticket}); not re-imported`,
    ]);
  });

  it('gives each BT / Leiva account its own method and keeps the rest on hub defaults', () => {
    expect(
      [
        'Efectivo (BT)',
        'Yape Leiva',
        'Plin Leiva',
        'Tarjeta Crédito (BT)',
        'Mercado Pago',
        'Transferencia Dólares (Leiva)',
        'Medio de pago de prueba',
      ].map(methodFor),
    ).toEqual([
      'efectivo-bt',
      'yape-leiva',
      'plin-leiva',
      'tarjeta-credito-bt',
      'card',
      'transferencia-dolares-leiva',
      'transfer',
    ]);
    const { methods } = buildPlan(
      {
        ...src,
        formasPago: [
          { nombre: 'Yape BT' },
          { nombre: 'Mercado Pago' },
          { nombre: 'Efectivo (BT)' },
        ],
      },
      none(),
      ACTOR,
    );
    expect(methods.map((m) => [m.id, m.label, m.takesTendered])).toEqual([
      ['yape-bt', 'Yape BT', false],
      ['efectivo-bt', 'Efectivo (BT)', true],
      ['efectivo-leiva', 'Efectivo (Leiva)', true],
      ['tarjeta-leiva', 'Tarjeta (Leiva)', false],
      ['plin-leiva', 'Plin Leiva', false],
    ]);
  });

  it('moves a payment off the old default method, but keeps one re-assigned in the hub', () => {
    const plan = buildPlan(src, none(), ACTOR);
    const yape = uuid5('payment:pago:300');
    const cash = uuid5('payment:pago:301');
    const card = uuid5('payment:pago:302');
    const ex = {
      ...none(),
      paymentMethods: new Map([
        [yape, 'yape'],
        [cash, 'transfer'],
        [card, 'tarjeta-leiva'],
      ]),
    };
    const { moves, kept } = methodRemaps(plan, ex);
    expect(moves).toEqual([{ id: yape, from: 'yape', to: 'yape-bt' }]);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain(cash);
  });
});
