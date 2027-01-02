import { describe, expect, it } from 'vitest';
import type { VisitRow } from '../visit';
import { chargeKind, journeySteps, type JourneyInput } from './steps';

const service = (over: Partial<VisitRow> = {}): VisitRow => ({
  id: 'b1',
  eventTypeId: 'e1',
  title: 'Lip filler',
  minutes: 60,
  status: 'accepted',
  paid: false,
  price: 850,
  paidAmount: 0,
  currency: 'PEN',
  funding: 'cash',
  referenced: [],
  ...over,
});
const everything = { edit: true, charge: true, book: true };
const input = (over: Partial<JourneyInput> = {}): JourneyInput => ({
  status: 'accepted',
  rows: [service()],
  products: [],
  plan: null,
  sales: 0,
  can: everything,
  ...over,
});
/** `confirm:done complete:current …` */
const trail = (over: Partial<JourneyInput> = {}) =>
  journeySteps(input(over))
    .map((s) => `${s.id}:${s.state}`)
    .join(' ');

describe('steps left for one appointment', () => {
  it('pending, unpaid: confirm comes first', () => {
    expect(trail({ status: 'pending', rows: [service({ status: 'pending' })] })).toBe(
      'confirm:current complete:upcoming charge:upcoming receipt:upcoming next:upcoming',
    );
  });
  it('confirmed, unpaid: complete, then charge', () => {
    expect(trail()).toBe(
      'confirm:done complete:current charge:upcoming receipt:upcoming next:upcoming',
    );
  });
  it('prepaid: nothing to charge, the receipt is ready, completing is left', () => {
    expect(trail({ rows: [service({ paid: true, paidAmount: 850 })], sales: 1 })).toBe(
      'confirm:done complete:current charge:done receipt:done next:upcoming',
    );
  });
  it('covered by a package: no charge and no receipt to wait for', () => {
    const over = { rows: [service({ funding: 'grant' })] };
    expect(chargeKind(input(over))).toBe('package');
    expect(trail(over)).toBe('confirm:done complete:current charge:done next:upcoming');
  });
  it('completed, unpaid: the charge is what is left', () => {
    expect(trail({ status: 'completed', rows: [service({ status: 'completed' })] })).toBe(
      'confirm:done complete:done charge:current receipt:upcoming next:upcoming',
    );
  });
  it('completed and paid: only the next appointment is left', () => {
    expect(
      trail({
        status: 'completed',
        rows: [service({ status: 'completed', paid: true, paidAmount: 850 })],
        sales: 1,
      }),
    ).toBe('confirm:done complete:done charge:done receipt:done next:current');
  });
  it('cancelled: nothing to do for it, except booking again (and an existing receipt)', () => {
    const rows = [service({ status: 'cancelled' })];
    expect(trail({ status: 'cancelled', rows })).toBe('next:current');
    expect(trail({ status: 'cancelled', rows, sales: 1 })).toBe('receipt:done next:current');
  });
  it('one service of a visit still open: the visit is not completed', () => {
    expect(trail({ rows: [service({ status: 'completed' }), service({ id: 'b2' })] })).toContain(
      'complete:current',
    );
  });
});

describe('how it is charged', () => {
  it('a missing price needs the till, never a sale at 0', () => {
    expect(chargeKind(input({ rows: [service({ price: null })] }))).toBe('till');
  });
  it('an unpaid instalment plan is charged in the till; a paid one is not charged', () => {
    const rows = [service({ funding: 'plan' })];
    expect(chargeKind(input({ rows, plan: { isPaid: false } }))).toBe('plan');
    expect(chargeKind(input({ rows, plan: { isPaid: true } }))).toBe('paid');
  });
});

describe('permission limits', () => {
  it('each step needs its own permission', () => {
    const allowed = (can: JourneyInput['can']) =>
      journeySteps(input({ can }))
        .filter((s) => s.allowed && s.state !== 'done')
        .map((s) => s.id);
    expect(allowed({ edit: false, charge: false, book: false })).toEqual(['receipt']);
    expect(allowed({ edit: true, charge: false, book: false })).toEqual(['complete', 'receipt']);
    expect(allowed(everything)).toEqual(['complete', 'charge', 'receipt', 'next']);
  });
});
