import { expect, it } from 'vitest';
import { workflowForm } from './form';
import { examSchema } from './exam';
import { evolveClinical, newClinical } from './clinical';
import { evolveCommercial, balances, newCommercial } from './commercial';
import { evolveHistory, newHistory } from './history';

const doctor = {
  role: 'doctor' as const,
  profile: 'doctor-test',
  initialCosmetology: false,
  cosmetologyProducts: [],
};
const cosmetic = {
  ...doctor,
  profile: 'cosmetic-test',
  role: 'cosmetologist' as const,
  initialCosmetology: true,
  cosmetologyProducts: ['skin'],
};
const obstetrician = { ...doctor, role: 'obstetrician' as const };
const now = '2026-12-21T16:00:00Z';
const note = {
  at: now,
  reason: 'Synthetic visit',
  history: 'Recorded history',
  retireHistory: false,
  examination: 'Recorded exam',
  diagnosis: 'Recorded assessment',
  treatmentPlan: 'Review',
};

it('attests the treating clinician, preserves a prior history on blank fields and corrects only with a reason', () => {
  const saved = evolveClinical(
    newClinical(),
    { type: 'consultation', note, finish: true },
    doctor,
    now,
  );
  expect(saved.consultation?.profile).toBe(doctor.profile);
  expect(() =>
    evolveClinical(saved, { type: 'correction', note, reason: '' }, doctor, now),
  ).toThrow();
  expect(() =>
    evolveClinical(saved, { type: 'correction', note, reason: 'Clinical review' }, cosmetic, now),
  ).toThrow();
  const corrected = evolveClinical(
    saved,
    {
      type: 'correction',
      note: { ...note, history: '', diagnosis: 'Corrected diagnosis' },
      reason: 'Clinical review',
    },
    doctor,
    now,
  );
  expect(corrected.consultation?.history).toBe('Recorded history');
  expect(corrected.corrections[0]?.previous.diagnosis).toBe('Recorded assessment');
});

it('keeps scheduling, reasoned reprogramming, and scoped procedure authorization separate', () => {
  expect(() =>
    evolveClinical(newClinical(), { type: 'consultation', note, finish: true }, obstetrician, now),
  ).toThrow();
  const draft = evolveClinical(
    newClinical(),
    { type: 'consultation', note, finish: true },
    doctor,
    now,
  );
  const booked = evolveClinical(
    draft,
    { type: 'schedule', id: 'control-test', at: '2026-12-22T18:00:00Z' },
    doctor,
    now,
  );
  expect(() =>
    evolveClinical(
      booked,
      { type: 'reschedule', id: 'control-test', at: '2026-12-23T18:00:00Z', reason: '' },
      doctor,
      now,
    ),
  ).toThrow();
  const moved = evolveClinical(
    booked,
    {
      type: 'reschedule',
      id: 'control-test',
      at: '2026-12-23T18:00:00Z',
      reason: 'The patient asked',
    },
    doctor,
    now,
  );
  expect(moved.controls[0]?.reschedules[0]?.previous).toBe('2026-12-22T18:00:00Z');
  const completion = {
    type: 'complete' as const,
    id: 'control-test',
    at: now,
    evolution: 'Review',
    examination: '',
    treatmentPlan: 'Recommend',
  };
  expect(() => evolveClinical(moved, completion, obstetrician, now)).toThrow();
  const completed = evolveClinical(moved, { ...completion, treatmentPlan: '' }, obstetrician, now);
  const treatment = {
    type: 'procedure' as const,
    id: 'control-test',
    reference: 'paid-line',
    at: now,
  };
  const proof = {
    product: 'skin',
    fullyPaid: true,
    evaluationRequired: true,
    evaluationApproved: true,
    doctorFirst: false,
  };
  expect(() =>
    evolveClinical(completed, treatment, cosmetic, now, { ...proof, fullyPaid: false }),
  ).toThrow();
  expect(() =>
    evolveClinical(completed, treatment, cosmetic, now, { ...proof, product: 'other' }),
  ).toThrow();
  expect(
    evolveClinical(completed, treatment, cosmetic, now, proof).controls[0]?.procedures,
  ).toHaveLength(1);
});

it('requires an unchanged quoted price, exact allocation splits, and bounded refunds or reversals', () => {
  const catalog = [
    { product: 'a', label: 'Synthetic service', unit: 1000, requiresEvaluation: false },
    { product: 'b', label: 'Synthetic product', unit: 800, requiresEvaluation: false },
  ];
  const policy = {
    prices: catalog,
    handleCash: true,
    discountRules: [{ key: 'fixture', maximumCents: 100, maximumBasisPoints: 1000 }],
    methods: ['cash'],
    evaluatedProducts: [],
  };
  const prepare = {
    type: 'sale' as const,
    lines: [
      { id: 'one', product: 'a', qty: 1, quoted: 1000, discount: 100, discountKey: 'fixture' },
      { id: 'two', product: 'b', qty: 1, quoted: 800, discount: 0, discountKey: '' },
    ],
  };
  const firstOffer = evolveCommercial(
    newCommercial(),
    { type: 'offer', id: 'one', product: 'a', kind: 'catalogue' },
    'closer',
    now,
    policy,
  );
  const offered = evolveCommercial(
    firstOffer,
    { type: 'offer', id: 'two', product: 'b', kind: 'catalogue' },
    'closer',
    now,
    policy,
  );
  expect(() =>
    evolveCommercial(offered, prepare, 'closer', now, {
      ...policy,
      prices: [{ ...catalog[0]!, unit: 1100 }, catalog[1]!],
    }),
  ).toThrow();
  const sale = evolveCommercial(offered, prepare, 'closer', now, policy);
  const payment = {
    type: 'payment' as const,
    id: 'p1',
    method: 'cash',
    received: 1200,
    allocations: [
      { id: 'a1', line: 'one', amount: 900 },
      { id: 'a2', line: 'two', amount: 300 },
    ],
  };
  expect(() =>
    evolveCommercial(sale, { ...payment, received: 1199 }, 'cashier', now, policy),
  ).toThrow();
  const paid = evolveCommercial(sale, payment, 'cashier', now, policy);
  expect(balances(paid)).toMatchObject({ total: 1700, paid: 1200, open: 500 });
  const refund = {
    type: 'adjust' as const,
    mode: 'refund' as const,
    confirmed: true,
    reason: 'Refund reason',
    method: 'cash',
    allocations: [{ allocation: 'a1', amount: 100 }],
  };
  expect(() =>
    evolveCommercial(paid, { ...refund, confirmed: false }, 'cashier', now, policy),
  ).toThrow('refund');
  const refunded = evolveCommercial(paid, refund, 'cashier', now, policy);
  expect(balances(refunded)).toMatchObject({ total: 1600, paid: 1100, open: 500 });
  const reversed = evolveCommercial(
    refunded,
    {
      ...refund,
      mode: 'reverse',
      method: '',
      allocations: [{ allocation: 'a1', amount: 100 }],
    },
    'cashier',
    now,
    policy,
  );
  expect(balances(reversed)).toMatchObject({ total: 1600, paid: 1000, open: 600 });
  expect(() =>
    evolveCommercial(
      refunded,
      { ...refund, mode: 'reverse', method: '', allocations: [{ allocation: 'a1', amount: 801 }] },
      'cashier',
      now,
      policy,
    ),
  ).toThrow();
  expect(() =>
    evolveCommercial(
      paid,
      { type: 'void', reason: 'Void', lines: ['one'] },
      'cashier',
      now,
      policy,
    ),
  ).toThrow();
});

it('keeps paper dates distinct from actual times and signed corrections separate from reconciliation', () => {
  const paper = {
    type: 'transcribe' as const,
    reference: 'Paper 14',
    occurredOn: '2025-05-01',
    occurredAt: '',
    summary: 'Synthetic historic note',
    stated: 100,
    entries: [{ kind: 'purchase' as const, reference: 'Paper charge', date: '', amount: 90 }],
    submit: true,
  };
  expect(() => evolveHistory(newHistory(), paper, 'doctor', true)).toThrow();
  const capture = evolveHistory(newHistory(), paper, 'digitizer', true);
  expect(capture.record?.occurredAt).toBe('');
  expect(capture.record?.occurredOn).toBe('2025-05-01');
  expect(() =>
    evolveHistory(capture, { type: 'reconcile', reason: 'Checked paper' }, 'digitizer'),
  ).toThrow();
  expect(() =>
    evolveHistory(capture, { type: 'reconcile', reason: 'Checked paper' }, 'cashier'),
  ).toThrow();
  const correction = {
    ...paper,
    type: 'correct-paper' as const,
    correction: 'Checked source page',
    summary: 'Corrected fixture',
  };
  expect(() => evolveHistory(capture, correction, 'digitizer')).toThrow();
  const corrected = evolveHistory(capture, correction, 'doctor');
  expect(corrected.corrections[0]?.previous.summary).toBe(paper.summary);
  expect(corrected.reconciliation).toBe('');
});

it('uses the latest follow-up outcome and cancels future plans on do-not-contact', () => {
  const policy = {
    prices: [{ product: 'a', label: 'Test', unit: 1000, requiresEvaluation: false }],
    methods: [],
    evaluatedProducts: [],
  };
  const offered = evolveCommercial(
    newCommercial(),
    { type: 'offer', id: 'offer', product: 'a', kind: 'medical' },
    'doctor',
    '2026-12-21T12:00:00Z',
    policy,
  );
  const scheduled = {
    type: 'follow-up' as const,
    id: 'follow-up',
    at: '2026-12-22T16:00:00Z',
    offer: 'offer',
    status: 'scheduled' as const,
    result: '',
    note: '',
  };
  const withPlan = evolveCommercial(offered, scheduled, 'closer', now, policy);
  const blocked = evolveCommercial(
    withPlan,
    { ...scheduled, id: 'enough', at: now, status: 'completed', result: 'NO_CONTACTAR' },
    'closer',
    now,
    policy,
  );
  expect(blocked.followUps.find((row) => row.id === 'follow-up')?.status).toBe('cancelled');
  expect(() =>
    evolveCommercial(blocked, { ...scheduled, id: 'next' }, 'closer', now, policy),
  ).toThrow('follow-up');
});

it('records source measurements with paired blood pressure, bounded units and textual lab results', () => {
  expect(examSchema.safeParse({ systolic: '100' }).success).toBe(false);
  expect(examSchema.safeParse({ systolic: '100.5', diastolic: '65' }).success).toBe(false);
  expect(examSchema.safeParse({ upper_abdominal: '10000' }).success).toBe(false);
  expect(examSchema.safeParse({ weight: '81.125' }).success).toBe(false);
  expect(
    examSchema.parse({
      systolic: '100',
      diastolic: '65',
      weight: '81,25',
      hdl: 'Pending confirmation',
    }),
  ).toEqual({ systolic: '100', diastolic: '65', weight: '81.25', hdl: 'Pending confirmation' });
});

it('reads the selected adjustment amounts from one payment without prorating lines', () => {
  const fields = new FormData();
  fields.set('command', 'adjust');
  fields.set('mode', 'refund');
  fields.set('reason', 'Confirmed return');
  fields.set('method', 'cash');
  fields.set('confirmed', 'on');
  for (const [allocation, amount] of [
    ['one', '10.05'],
    ['two', ''],
    ['three', '4,50'],
  ]) {
    fields.append('adjustmentAllocation', allocation);
    fields.append('adjustmentAmount', amount);
  }
  expect(workflowForm(fields)).toMatchObject({
    confirmed: true,
    allocations: [
      { allocation: 'one', amount: 1005 },
      { allocation: 'three', amount: 450 },
    ],
  });
});
