import { SYSTEM_AUTOMATIONS } from '$lib/automations/system-automations';
import { isCronAuthPath } from '$lib/server/cron-auth-path';
import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';

const boundary = vi.hoisted(() => ({
  env: { CRON_SECRET: 'synthetic-cron-secret' } as Record<string, string>,
  db: { fixture: 'core-db' },
  telemetry: vi.fn(),
  payloads: vi.fn(),
  history: vi.fn(),
}));
vi.mock('$env/dynamic/private', () => ({ env: boundary.env }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => boundary.db }));
vi.mock('$server/services/retention.service', () => ({ runRetention: boundary.telemetry }));
vi.mock('$server/services/job-payload-retention', () => ({
  pruneFinishedJobPayloads: boundary.payloads,
}));
vi.mock('$server/services/change-history-retention', () => ({
  pruneChangeHistory: boundary.history,
}));
import { GET as tick } from './+server';
import { GET as applyTick } from './apply/+server';

const event = (path: string, authorization?: string) =>
  ({
    request: new Request(`http://fixture.invalid${path}`, {
      headers: authorization ? { authorization } : {},
    }),
    url: new URL(`http://fixture.invalid${path}`),
  }) as unknown as Parameters<RequestHandler>[0];
const AUTH = 'Bearer synthetic-cron-secret';
const APPLY_PATH = '/api/reliability/retention/tick/apply';

beforeEach(() => {
  vi.clearAllMocks();
  boundary.env.CRON_SECRET = 'synthetic-cron-secret';
  boundary.telemetry.mockResolvedValue({ now: 1, applied: true, tiers: [], total: 0 });
  boundary.payloads.mockResolvedValue({ pages: { rows: 3 }, batches: { rows: 1 } });
  boundary.history.mockResolvedValue({ applied: true, rows: 4, bytes: 4000 });
});

it.each([undefined, 'Bearer wrong', 'bearer synthetic-cron-secret'])(
  'refuses the apply tick without the exact secret (%s) before any database work',
  async (header) => {
    await expect(applyTick(event(APPLY_PATH, header))).rejects.toMatchObject({ status: 401 });
    expect(boundary.telemetry).not.toHaveBeenCalled();
    expect(boundary.payloads).not.toHaveBeenCalled();
    expect(boundary.history).not.toHaveBeenCalled();
  },
);

it('the apply tick blanks finished job payloads (spec 206) and prunes telemetry', async () => {
  const response = await applyTick(event(APPLY_PATH, AUTH));
  expect(response.status).toBe(200);
  expect(boundary.payloads).toHaveBeenCalledWith(boundary.db, { apply: true, maxBatches: 10 });
  expect(boundary.telemetry).toHaveBeenCalledWith({ apply: true });
  expect(await response.json()).toMatchObject({ jobPayloads: { pages: { rows: 3 } } });
});

it('the apply tick also deletes change history past each org plan window (spec 207)', async () => {
  const response = await applyTick(event(APPLY_PATH, AUTH));
  expect(boundary.history).toHaveBeenCalledWith(boundary.db, { apply: true, maxBatches: 10 });
  expect(await response.json()).toMatchObject({ changeHistory: { rows: 4 } });
});

it('a change history failure still runs the other prunes and answers 500', async () => {
  boundary.history.mockRejectedValue(new Error('statement timeout'));
  const response = await applyTick(event(APPLY_PATH, AUTH));
  expect(boundary.payloads).toHaveBeenCalled();
  expect(boundary.telemetry).toHaveBeenCalled();
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ changeHistory: { error: 'statement timeout' } });
});

it('the plain tick stays a dry run unless ?apply=1', async () => {
  await tick(event('/api/reliability/retention/tick', AUTH));
  expect(boundary.payloads).toHaveBeenCalledWith(boundary.db, { apply: false, maxBatches: 10 });
  expect(boundary.history).toHaveBeenCalledWith(boundary.db, { apply: false, maxBatches: 10 });
  expect(boundary.telemetry).toHaveBeenCalledWith({ apply: false });
});

it('a telemetry failure still runs the job payload retention and answers 500', async () => {
  boundary.telemetry.mockRejectedValue(new Error('legacy database unreachable'));
  const response = await applyTick(event(APPLY_PATH, AUTH));
  expect(boundary.payloads).toHaveBeenCalledWith(boundary.db, { apply: true, maxBatches: 10 });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    telemetry: { error: 'legacy database unreachable' },
    jobPayloads: { pages: { rows: 3 } },
  });
});

it('telemetry still runs after a job payload failure, and the tick answers 500', async () => {
  boundary.payloads.mockRejectedValue(new Error('statement timeout'));
  const response = await applyTick(event(APPLY_PATH, AUTH));
  expect(boundary.telemetry).toHaveBeenCalledWith({ apply: true });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ jobPayloads: { error: 'statement timeout' } });
});

it('finishes the job payload prune before the unbounded telemetry delete starts', async () => {
  // A telemetry delete that outlives the function limit must not starve the payload prune.
  const order: string[] = [];
  boundary.payloads.mockImplementation(async () => {
    order.push('payloads:start');
    await Promise.resolve();
    order.push('payloads:end');
    return { pages: { rows: 3 }, batches: { rows: 1 } };
  });
  boundary.telemetry.mockImplementation(async () => {
    order.push('telemetry:start');
    return { now: 1, applied: true, tiers: [], total: 0 };
  });
  await applyTick(event(APPLY_PATH, AUTH));
  expect(order).toEqual(['payloads:start', 'payloads:end', 'telemetry:start']);
});

it('Vercel runs the apply tick once a day outside the 01:00-02:30 Lima maintenance window', () => {
  const manifest = JSON.parse(readFileSync('vercel.json', 'utf8')) as {
    crons: Array<{ path: string; schedule: string }>;
  };
  const scheduled = manifest.crons.filter((row) => row.path.startsWith('/api/reliability/'));
  expect(scheduled).toEqual([{ path: APPLY_PATH, schedule: '0 9 * * *' }]);
  // Schedules are UTC; Lima is UTC-5, so the window is 06:00-07:30 UTC.
  const [minute, hour] = scheduled[0].schedule.split(' ').map(Number);
  const utcMinutes = hour * 60 + minute;
  expect(utcMinutes < 6 * 60 || utcMinutes > 7 * 60 + 30).toBe(true);
  expect(isCronAuthPath(APPLY_PATH)).toBe(true);
  expect(SYSTEM_AUTOMATIONS.filter((row) => row.key === 'retention')).toEqual([
    { path: APPLY_PATH, key: 'retention', cadence: 'daily', wiring: 'vercel' },
  ]);
});
