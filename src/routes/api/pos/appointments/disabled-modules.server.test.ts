import { beforeEach, expect, it, vi } from 'vitest';
import { POST as CREATE } from './+server';
import { PATCH } from './[id]/+server';
import { POST as GROUP } from './[id]/group/+server';
import { GET as SLOTS } from './slots/+server';
import { refusalMessage } from '$lib/components/scheduling/kit/write-refusal';

const fake = vi.hoisted(() => ({ scheduling: true, pos: true, handled: vi.fn() }));
vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'fixture' }) }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ({ tenantId: 'fixture-org' }) }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: () => null }));
vi.mock('$server/services/modules.service', () => ({
  isModuleEnabled: async (_ctx: unknown, moduleId: 'scheduling' | 'pos') => fake[moduleId],
}));
vi.mock('../../scheduling/bookings/_handlers', () => ({
  createBookingResponse: fake.handled,
  patchBookingResponse: fake.handled,
  groupBookingResponse: fake.handled,
  bookingDetailResponse: fake.handled,
}));
vi.mock('../../scheduling/slots/_response', () => ({ staffSlotsResponse: fake.handled }));

beforeEach(() => {
  fake.scheduling = true;
  fake.pos = true;
  fake.handled.mockClear();
});

const cases = [
  ['POST', '/api/pos/appointments', CREATE],
  ['PATCH', '/api/pos/appointments/book-1', PATCH],
  ['POST', '/api/pos/appointments/book-1/group', GROUP],
  ['GET', '/api/pos/appointments/slots', SLOTS],
] as const;

it.each(cases)(
  '%s %s stops for each independently disabled module without changing the response',
  async (method, endpoint, handler) => {
    const url = new URL(endpoint, 'http://localhost');
    for (const off of ['scheduling', 'pos'] as const) {
      fake.scheduling = off !== 'scheduling';
      fake.pos = off !== 'pos';
      let result: unknown;
      try {
        result = await handler({
          locals: {},
          request: new Request(url, { method }),
          url,
          params: { id: 'book-1' },
        } as Parameters<typeof handler>[0]);
      } catch (failure) {
        result = failure;
      }
      expect(result).toMatchObject({
        status: 404,
        body: { message: 'Not found', error: 'Not found', code: 'module_disabled' },
      });
      if (!result || typeof result !== 'object' || !('body' in result))
        throw new Error('No refusal body');
      expect(result.body).toEqual({
        message: 'Not found',
        error: 'Not found',
        code: 'module_disabled',
      });
      expect(refusalMessage(404, result.body, endpoint)).toBe(
        'A module required for this appointment is turned off for this organization.',
      );
      expect(fake.handled).not.toHaveBeenCalled();
    }
  },
);
