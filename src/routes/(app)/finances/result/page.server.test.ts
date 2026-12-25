import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithRequestCapabilities } from '$server/auth/effective-authority';
import { buildCapabilities, type CapabilityOverrideRow } from '$server/services/rbac.service';
import { ROUTE_ACCESS_POLICY_OVERRIDES } from '$lib/routes/route-access-registry';

// Real permission rules and the real gate; only the identity, module switch and data are fixtures.
const f = vi.hoisted(() => ({ modules: {} as Record<string, boolean> }));
const service = vi.hoisted(() => ({
  resultForPeriod: vi.fn(async () => ({ result: 437 })),
  listCosts: vi.fn(async () => []),
  createCost: vi.fn(async () => ({ id: 'cost' })),
  updateCost: vi.fn(async () => ({ id: 'cost' })),
  voidCost: vi.fn(async () => {}),
  costHistory: vi.fn(async () => []),
  saveCostTypes: vi.fn(async () => []),
  setSalesSource: vi.fn(async () => []),
}));
vi.mock('$server/services/finance-costs.service', () => ({
  ...service,
  CostError: class CostError extends Error {
    constructor(
      message: string,
      readonly code: string,
      readonly month?: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('$server/services/finance.service', () => ({
  getFinSettings: async () => ({ timezone: 'America/Lima', currency: 'PEN' }),
}));
vi.mock('$server/services/modules.service', () => ({
  isModuleEnabled: async (_ctx: unknown, id: string) => f.modules[id] ?? true,
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({}) }));

import { CostError } from '$server/services/finance-costs.service';
import * as costs from '../../../api/finances/costs/+server';
import * as cost from '../../../api/finances/costs/[id]/+server';
import * as history from '../../../api/finances/costs/[id]/history/+server';
import * as types from '../../../api/finances/costs/types/+server';
import * as source from '../../../api/finances/costs/sales-source/+server';
import { load } from './+page.server';

const ORG = 'org-1';
const rule = (row: Partial<CapabilityOverrideRow>): CapabilityOverrideRow => ({
  role_key: 'admin',
  module: 'finance',
  can_view: true,
  can_create: true,
  can_edit: true,
  can_delete: true,
  can_export: true,
  can_manage: true,
  ...row,
});
const locals = {
  user: { id: 'u1', supabaseId: 'u1', role: 'user', displayName: 'Owner' },
  tenantCtx: { tenantId: ORG },
  orgId: ORG,
  orgKind: 'business',
  moduleStates: { stock: false },
} as unknown as App.Locals;

type Handler = (event: never) => unknown;
const body = {
  typeId: 'rent',
  cadence: 'monthly',
  amount: 3100,
  coversFrom: '2026-03-01',
  coversTo: null,
};
const call = (handler: Handler, method: string, payload?: unknown, search = '') =>
  handler({
    locals,
    params: { id: 'cost' },
    depends: () => {},
    url: new URL(`http://localhost/finances/result${search}`),
    request: new Request('http://localhost/', {
      method,
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }),
  } as never);

const DAYS = '?from=2026-03-12&to=2026-03-12';
const CHOICE = { source: 'till', from: '2026-05', expected: [] };
const doors: [string, () => unknown][] = [
  ['the page', () => call(load as Handler, 'GET', undefined, DAYS)],
  ['the list', () => call(costs.GET as Handler, 'GET', undefined, DAYS)],
  ['create', () => call(costs.POST as Handler, 'POST', body)],
  [
    'change',
    () =>
      call(cost.PATCH as Handler, 'PATCH', { amount: 1, updatedAt: '2026-03-01T00:00:00.000Z' }),
  ],
  ['remove', () => call(cost.DELETE as Handler, 'DELETE')],
  ['history', () => call(history.GET as Handler, 'GET')],
  ['types', () => call(types.PUT as Handler, 'PUT', { loaded: [], types: [] })],
  ['the source of sales', () => call(source.PUT as Handler, 'PUT', CHOICE)],
];
const as = (role: string, work: () => unknown, rules: CapabilityOverrideRow[] = []) =>
  runWithRequestCapabilities(
    { orgId: ORG, profileId: 'u1', capabilities: buildCapabilities([role], rules) },
    async () => work(),
  );
const nothingRan = () =>
  Object.values(service).forEach((spy) => expect(spy).not.toHaveBeenCalled());

beforeEach(() => {
  vi.stubEnv('HUB_COSTS_RESULT_214_ORG_IDS', ORG);
  f.modules = {};
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());

describe.each(doors)('%s', (_name, open) => {
  it.each(['staff', 'viewer', 'manager'])('is closed to a default %s', async (role) => {
    await expect(as(role, open)).rejects.toMatchObject({ status: 403 });
    nothingRan();
  });

  it('is closed to an admin without "Cost & margin"', async () => {
    await expect(as('admin', open, [rule({ field_level: 0 })])).rejects.toMatchObject({
      status: 403,
    });
    nothingRan();
  });

  it.each(['', '*', 'org-2'])('answers 404 when the switch is "%s"', async (setting) => {
    vi.stubEnv('HUB_COSTS_RESULT_214_ORG_IDS', setting);
    await expect(as('owner', open)).rejects.toMatchObject({ status: 404 });
    nothingRan();
  });

  it('answers 404 when Finances is off', async () => {
    f.modules = { finances: false };
    await expect(as('owner', open)).rejects.toMatchObject({ status: 404 });
    nothingRan();
  });

  it.each(['owner', 'admin'])('opens for a default %s', async (role) => {
    await expect(as(role, open)).resolves.toBeTruthy();
  });
});

describe('the result page', () => {
  it('passes the picked days, the organization kind and the module switches on', async () => {
    await expect(as('owner', doors[0][1])).resolves.toEqual({ result: { result: 437 } });
    expect(service.resultForPeriod).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: ORG }),
      { from: '2026-03-12', to: '2026-03-12' },
      'business',
      { stock: false },
    );
  });

  it('is not registered as a plain finance view page', () => {
    expect(ROUTE_ACCESS_POLICY_OVERRIDES['/finances/result']).toBe('org-capability:finance:manage');
  });
});

describe('the costs API', () => {
  it('asks for finance:delete to remove a cost', async () => {
    await expect(
      as('admin', () => call(cost.DELETE as Handler, 'DELETE'), [rule({ can_delete: false })]),
    ).rejects.toMatchObject({ status: 403 });
    nothingRan();
  });

  it('passes a choice of source on, with the state of the till', async () => {
    const choose = () => as('owner', () => call(source.PUT as Handler, 'PUT', CHOICE));
    await choose();
    f.modules = { pos: false };
    await choose();
    const scope = expect.objectContaining({ tenantId: ORG });
    const actor = { id: 'u1', name: 'Owner' };
    expect(service.setSalesSource.mock.calls).toEqual([
      [scope, CHOICE, true, actor],
      [scope, CHOICE, false, actor],
    ]);
  });

  it.each([
    ['the till is off', new CostError('off', 'till_off'), 409],
    ['a month too far ahead', new CostError('month', 'invalid_source'), 400],
  ])('answers when %s', async (_name, refusal, status) => {
    service.setSalesSource.mockRejectedValueOnce(refusal);
    const response = (await as('owner', () =>
      call(source.PUT as Handler, 'PUT', CHOICE),
    )) as Response;
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code: refusal.code });
  });

  it('answers a closed month with its name', async () => {
    service.createCost.mockRejectedValueOnce(new CostError('closed', 'period_locked', '2026-03'));
    const response = (await as('owner', doors[2][1])) as Response;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'period_locked', month: '2026-03' });
  });

  it('keeps the amounts of a failed query out of the answer and the logs', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.createCost.mockRejectedValueOnce(
      Object.assign(new Error('Failed query: insert … params: 6200.00'), {
        query: 'insert',
        params: ['6200.00'],
        cause: { code: '08006' },
      }),
    );
    const failure = await as('owner', doors[2][1]).catch((e: unknown) => e);
    expect(failure).toMatchObject({ status: 503 });
    expect(JSON.stringify([failure, log.mock.calls])).not.toContain('6200');
    log.mockRestore();
  });

  it('refuses a range that is not made of days', async () => {
    await expect(
      as('owner', () => call(costs.GET as Handler, 'GET', undefined, '?from=2026-03-01')),
    ).rejects.toMatchObject({ status: 400 });
  });
});
