/**
 * `listEventTypes`' catalog-money join — the Price column of the appointment
 * form's Services table. Same mock-db style as the booking suites: what is
 * under test is the PROJECTION (which price reaches the caller, and what
 * "unpriced" looks like), not the SQL the LEFT JOIN compiles to.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { createMockDb } from '$server/test-utils/mock-db';
import {
  getResourceSchedule,
  getResourceSchedules,
  listEventKinds,
  listEventTypes,
  upsertEventType,
  type EventTypeInput,
} from './scheduling.service';

beforeEach(() => {
  vi.clearAllMocks();
});

const ctx = (db: unknown) => ({ db: db as never, tenantId: 'org-1' });

/** An event-type row as the join returns it, beside its product's unit price
 *  (null = no product, an inactive product, or a missing one — the LEFT JOIN
 *  cannot tell them apart and neither can the operator). */
const joined = (id: string, productId: string | null, unitPrice: string | null) => ({
  type: { id, orgId: 'org-1', title: `Service ${id}`, length: 30, productId, active: true },
  unitPrice,
});

describe('listEventTypes catalog price', () => {
  it('carries the joined unit price and the org currency per service', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [joined('et-a', 'p-a', '120.00'), joined('et-b', null, null)],
      [{ currency: 'PEN' }],
      [{ eventTypeId: 'et-a', resourceId: 'staff-1' }],
    ]);

    const rows = await listEventTypes(ctx(db));

    expect(rows).toEqual([
      expect.objectContaining({
        id: 'et-a',
        price: 120,
        currency: 'PEN',
        resourceIds: ['staff-1'],
      }),
      // No product ⇒ no price. NOT 0: the column must render "—".
      expect.objectContaining({ id: 'et-b', price: null, currency: 'PEN', resourceIds: [] }),
    ]);
  });

  it('reads an unparseable stored price as unpriced rather than free', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[joined('et-a', 'p-a', 'NaN')], [{ currency: 'PEN' }], []]);

    const [row] = await listEventTypes(ctx(db));

    expect(row.price).toBeNull();
  });

  it('still lists the services when POS has no currency to offer', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[joined('et-a', 'p-a', '50.00')], [], []]);

    const [row] = await listEventTypes(ctx(db));

    // `getPosCurrencyInTx` falls back to the POS default when the row is absent.
    expect(row).toMatchObject({ price: 50, currency: 'PEN' });
  });

  it('skips both the currency and the link read when the org has no services', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);

    expect(await listEventTypes(ctx(db))).toEqual([]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});

describe('getResourceSchedules', () => {
  const schedule = (n: number) => ({
    id: `schedule-${n}`,
    orgId: 'org-1',
    resourceId: `staff-${n}`,
    timezone: 'America/Lima',
    updatedAt: new Date(n),
  });
  const rule = (n: number, startTime: string) => ({ scheduleId: `schedule-${n}`, startTime });

  it('reads eight staff in two statements and answers in the order asked', async () => {
    const { db, resolveSequence } = createMockDb();
    const staff = [1, 2, 3, 4, 5, 6, 7];
    resolveSequence([staff.map(schedule), [rule(2, '09:00'), rule(1, '08:00'), rule(2, '14:00')]]);

    const rows = await getResourceSchedules(ctx(db), [
      'staff-2',
      'staff-none',
      'staff-1',
      ...staff.slice(2).map((n) => `staff-${n}`),
    ]);

    expect(rows.map((r) => r?.scheduleId ?? null).slice(0, 4)).toEqual([
      'schedule-2',
      null, // no schedule at all: unknown, not closed
      'schedule-1',
      'schedule-3',
    ]);
    expect(rows[0]).toMatchObject({
      timezone: 'America/Lima',
      updatedAt: new Date(2),
      rules: [{ startTime: '09:00' }, { startTime: '14:00' }],
    });
    expect(rows[3]?.rules).toEqual([]); // a schedule without hours is not a missing schedule
    const spies = db as unknown as Record<'select' | 'selectDistinctOn', Mock>;
    expect(spies.selectDistinctOn.mock.calls.length + spies.select.mock.calls.length).toBe(2);
  });

  it('asks nothing for an empty team, and one person still gets one answer', async () => {
    const { db, resolveSequence } = createMockDb();
    expect(await getResourceSchedules(ctx(db), [])).toEqual([]);
    resolveSequence([[schedule(1)], [rule(1, '08:00')]]);
    expect(await getResourceSchedule(ctx(db), 'staff-1')).toMatchObject({
      scheduleId: 'schedule-1',
    });
    resolveSequence([[]]);
    expect(await getResourceSchedule(ctx(db), 'staff-9')).toBeNull();
  });
});

/** The `.set()` payload of every update, in write order — same wrapper the
 *  scheduling-bookings suites use. */
function captureUpdates(db: unknown) {
  const seen: Record<string, unknown>[] = [];
  const target = db as Record<string, unknown>;
  const inner = target.update as (...a: unknown[]) => Record<string, unknown>;
  target.update = vi.fn((...args: unknown[]) => {
    const chain = inner(...args);
    return new Proxy(chain, {
      get(t, prop) {
        if (prop === 'set')
          return (v: Record<string, unknown>) => {
            seen.push(v);
            return (t.set as (x: unknown) => unknown)(v);
          };
        return t[prop as string];
      },
    });
  });
  return seen;
}

const baseInput = (patch: Partial<EventTypeInput> = {}): EventTypeInput => ({
  slug: 'et-1',
  title: 'New Title From Form',
  length: 30,
  active: false,
  resourceIds: [],
  ...patch,
});

describe('upsertEventType catalog ownership (spec 2026-10-10-hub-catalog-service-unification D7)', () => {
  it('ignores title/active from the API for a catalog-owned row (product_id set)', async () => {
    const { db, resolveSequence } = createMockDb();
    const updates = captureUpdates(db);
    resolveSequence([
      [{ productId: 'p-1', title: 'Catalog Name', active: true }],
      [{ updatedAt: new Date() }],
    ]);

    await upsertEventType(ctx(db), baseInput(), 'et-1');

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ title: 'Catalog Name', active: true });
  });

  it('still lets the API edit title/active on a legacy orphan row (no product_id)', async () => {
    const { db, resolveSequence } = createMockDb();
    const updates = captureUpdates(db);
    resolveSequence([
      [{ productId: null, title: 'Old Orphan Title', active: true }],
      [{ updatedAt: new Date() }],
    ]);

    await upsertEventType(ctx(db), baseInput(), 'et-1');

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ title: 'New Title From Form', active: false });
  });
});

type KindRow = { id: string; orgId: string; name: string; position: number } & Record<
  string,
  unknown
>;

/** `sched_event_kinds` in memory, enforcing `sched_event_kinds_org_name_uniq`
 *  the way PostgreSQL does: a plain insert of a taken (org_id, name) throws
 *  23505, an `onConflictDoNothing()` insert skips the taken rows. Every
 *  write is visible at once, as a committed sibling's rows are under READ
 *  COMMITTED. `racedReads` holds that many first reads until all have run,
 *  so two loads both see the org empty before either seeds. */
function kindsTable(seed: KindRow[] = [], racedReads = 0) {
  const rows = [...seed];
  let waiting = racedReads;
  let open!: () => void;
  const allRead = new Promise<void>((resolve) => (open = resolve));
  if (!waiting) open();
  const insert = vi.fn((values: KindRow[], skipTaken: boolean) => {
    const added: KindRow[] = [];
    for (const v of values) {
      const row = { ...v, id: crypto.randomUUID() };
      if (rows.some((r) => r.orgId === row.orgId && r.name === row.name)) {
        if (skipTaken) continue;
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
          constraint_name: 'sched_event_kinds_org_name_uniq',
        });
      }
      rows.push(row);
      added.push(row);
    }
    return added;
  });
  const tx = {
    execute: async () => [],
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: async () => {
            const snapshot = rows.filter((r) => r.orgId === 'org-1');
            if (waiting > 0 && --waiting === 0) open();
            await allRead;
            return snapshot.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
          },
        }),
      }),
    }),
    insert: () => ({
      values: (values: KindRow[]) => {
        const lenient = () => Promise.resolve().then(() => insert(values, true));
        return {
          returning: () => Promise.resolve().then(() => insert(values, false)),
          onConflictDoNothing: () => ({
            then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
              lenient().then(ok, ko),
            returning: lenient,
          }),
        };
      },
    }),
  };
  const db = { transaction: <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx) };
  return { db, rows, insert };
}

describe('listEventKinds reads only', () => {
  it('returns no kinds and writes nothing for an org that has none, even under two concurrent loads', async () => {
    const { db, rows, insert } = kindsTable([], 2);

    const [a, b] = await Promise.all([listEventKinds(ctx(db)), listEventKinds(ctx(db))]);

    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(rows).toHaveLength(0);
    expect(insert).not.toHaveBeenCalled();
  });

  it('makes no write for an org that already has kinds', async () => {
    const { db, insert } = kindsTable([
      {
        id: 'k-1',
        orgId: 'org-1',
        name: 'Consulta',
        color: '#000000',
        position: 0,
        isDefault: true,
      },
    ]);

    const kinds = await listEventKinds(ctx(db));

    expect(kinds.map((k) => k.name)).toEqual(['Consulta']);
    expect(insert).not.toHaveBeenCalled();
  });
});
