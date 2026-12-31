import { afterEach, expect, it, vi } from 'vitest';
import { INBOX_RULES } from '.';
import { evaluateInboxRules } from '../evaluate';
import { servicePaidUnscheduledRule } from './service-paid-unscheduled';
import { shiftOpenAfterHoursRule } from './shift-open-after-hours';
import { visitUnpaidRule } from './visit-unpaid';

const mocks = vi.hoisted(() => ({ getCoreDb: vi.fn(), listModuleStates: vi.fn() }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: mocks.getCoreDb }));
vi.mock('$server/services/modules.service', () => ({ listModuleStates: mocks.listModuleStates }));
vi.mock('$server/services/inbox/inbox.service', () => ({
  insertNotifications: vi.fn(),
  resolveByKeys: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

it('assigns the actual inbox rules to the known switch IDs', () => {
  expect(Object.fromEntries(INBOX_RULES.map((rule) => [rule.key, rule.toggleId]))).toEqual({
    'appointment.overdue': 'scheduling',
    'visit.unpaid': 'pos',
    'shift.open_after_hours': 'pos',
    'stock.low': 'stock',
    'service.paid_unscheduled': 'scheduling',
    'package.expiring': 'pos',
    'plan.overdue': 'pos',
    'finance.sync_failed': 'finances',
    'crm.dni_pending': 'crm',
    'crm.birthday': 'crm',
    'appointment.reconfirm': 'scheduling',
    'pos.sunat_pending': 'pos',
    'reminders.failing': 'scheduling',
  });
});

it.each(['pos', 'scheduling'] as const)(
  'requires both modules for mixed rules when %s is off in only one org',
  async (off) => {
    mocks.getCoreDb.mockReturnValue({
      execute: vi.fn().mockResolvedValue([{ org_id: 'org-a' }, { org_id: 'org-b' }]),
    });
    mocks.listModuleStates
      .mockReset()
      .mockImplementation(async ({ tenantId }: { tenantId: string }) =>
        tenantId === 'org-a' ? { pos: off !== 'pos', scheduling: off !== 'scheduling' } : {},
      );
    for (const rule of INBOX_RULES)
      vi.spyOn(rule, 'evaluate').mockResolvedValue({ upserts: [], resolve: [] });

    await evaluateInboxRules(new Date('2026-10-10T12:00:00Z'));

    const evaluatedOrgs = (evaluate: typeof visitUnpaidRule.evaluate) =>
      vi.mocked(evaluate).mock.calls.map(([ctx]) => ctx.tenantId);
    expect(evaluatedOrgs(visitUnpaidRule.evaluate)).toEqual(['org-b']);
    expect(evaluatedOrgs(servicePaidUnscheduledRule.evaluate)).toEqual(['org-b']);
    expect(evaluatedOrgs(shiftOpenAfterHoursRule.evaluate)).toEqual(
      off === 'pos' ? ['org-b'] : ['org-a', 'org-b'],
    );
    expect(mocks.listModuleStates.mock.calls.map(([ctx]) => ctx.tenantId)).toEqual([
      'org-a',
      'org-b',
    ]);
  },
);
