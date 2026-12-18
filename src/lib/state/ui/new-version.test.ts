import { afterEach, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ toastInfo: vi.fn() }));
vi.mock('./toast.svelte', () => toast);
const { notifyNewVersion } = await import('./new-version');

afterEach(() => vi.unstubAllGlobals());

it('asks once per tab to reload and reloads only when asked', () => {
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  notifyNewVersion();
  notifyNewVersion(); // the next version poll must not stack a second notice
  expect(toast.toastInfo).toHaveBeenCalledOnce();
  const [, , overrides] = toast.toastInfo.mock.calls[0] as [
    string,
    undefined,
    { duration: number; action: { label: string; onClick: () => void } },
  ];
  expect(overrides.duration).toBe(Infinity);
  expect(reload).not.toHaveBeenCalled();
  overrides.action.onClick();
  expect(reload).toHaveBeenCalledOnce();
});
