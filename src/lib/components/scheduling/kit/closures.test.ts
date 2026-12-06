import { afterEach, expect, it, vi } from 'vitest';
import { reopenClosure } from './closures';

const toasts = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock('$lib/state/ui/toast.svelte', () => toasts);

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  [403, 'forbidden', 'Your role cannot close the agenda'],
  [404, 'module_disabled', 'Scheduling is turned off for this organization.'],
  [404, 'not_found', 'Could not save the agenda closure'],
])('shows the appropriate reopen refusal for %s %s', async (status, code, message) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ code }, { status })),
  );
  const refresh = vi.fn();
  await expect(
    reopenClosure(
      {
        id: 'fixture-id',
        groupId: 'fixture-group',
        groupSize: 1,
        start: '2026-12-06T14:00:00Z',
        end: '2026-12-06T16:00:00Z',
        reason: 'Fixture closure',
      },
      false,
      refresh,
    ),
  ).resolves.toBe(false);
  expect(toasts.toastError).toHaveBeenCalledWith(message);
  expect(toasts.toastSuccess).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});
