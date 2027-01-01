import { describe, it, expect, vi } from 'vitest';
import { refusalBody, refusalMessage } from './write-refusal';

vi.mock('$lib/paraglide/messages', () => ({
  no_permission: () => '<no_permission>',
  sched_detail_conflict: () => '<sched_detail_conflict>',
  sched_detail_service_remove_blocked: () => '<sched_detail_service_remove_blocked>',
  sched_visit_last_service: () => '<sched_visit_last_service>',
  sched_visit_duplicate_product: () => '<sched_visit_duplicate_product>',
  sched_write_failed: () => '<sched_write_failed>',
}));

const ENGLISH = 'You do not have permission to perform this action.';

describe('refusalMessage', () => {
  const cases: [string, number, unknown, string][] = [
    ['central write gate 403', 403, { error: ENGLISH }, '<no_permission>'],
    ['requireOrgCapability 403', 403, { message: 'pos: edit required' }, '<no_permission>'],
    ['module-off 403', 403, { message: 'scheduling module disabled' }, '<no_permission>'],
    [
      '409 conflict (scheduling shape)',
      409,
      { error: 'conflict', message: 'Conflicts with "X"' },
      '<sched_detail_conflict>',
    ],
    [
      '409 referenced',
      409,
      { error: 'referenced', references: ['ticket'], message: 'x' },
      '<sched_detail_service_remove_blocked>',
    ],
    [
      '409 last_service',
      409,
      { error: 'last_service', message: 'x' },
      '<sched_visit_last_service>',
    ],
    [
      '409 duplicate_product',
      409,
      { error: 'duplicate_product', message: 'x' },
      '<sched_visit_duplicate_product>',
    ],
    [
      '409 conflict (POS shape)',
      409,
      { error: 'Slot taken', code: 'conflict' },
      '<sched_detail_conflict>',
    ],
    [
      '400 with English message',
      400,
      { message: 'start must be before end' },
      '<sched_write_failed>',
    ],
    [
      '404 POS shape',
      404,
      { error: 'ticket not found', code: 'not_found' },
      '<sched_write_failed>',
    ],
    ['401', 401, { error: 'Unauthorized' }, '<sched_write_failed>'],
    ['null body', 500, null, '<sched_write_failed>'],
    [
      'unknown code, known error',
      409,
      { code: 'something_else', error: 'last_service' },
      '<sched_visit_last_service>',
    ],
  ];

  it.each(cases)('%s', (_name, status, body, expected) => {
    const out = refusalMessage(status, body);
    expect(out).toBe(expected);
    expect(out).not.toMatch(/\b\d{3}\b/);
  });
});

describe('refusalBody', () => {
  it('parses JSON and turns a non-JSON body into null', async () => {
    expect(await refusalBody(new Response('{"error":"conflict"}', { status: 409 }))).toEqual({
      error: 'conflict',
    });
    expect(await refusalBody(new Response('<html>', { status: 502 }))).toBeNull();
    expect(await refusalBody(new Response(null, { status: 500 }))).toBeNull();
  });
});
