// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { assertPattern } from '$lib/a11y/assert-pattern';
import { inactiveSimulation } from '$lib/role-simulation';

const harness = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  admin: false,
  transition: vi.fn(),
}));
vi.mock('$app/state', () => ({
  page: {
    get data() {
      return harness.data;
    },
    url: new URL('http://localhost/en/account/home'),
  },
}));
vi.mock('$lib/services/role-simulation-client', async (load) => ({
  ...(await load<typeof import('$lib/services/role-simulation-client')>()),
  transitionRoleSimulation: harness.transition,
}));
vi.mock('$lib/state/features/user.svelte', () => ({
  isAdmin: {
    get value() {
      return harness.admin;
    },
  },
  userState: {
    user: { id: 'actor', email: 'actor@example.test', displayName: 'Actor' },
    role: 'user',
  },
  logout: vi.fn(),
}));
vi.mock('$lib/services/gateway.svelte', () => ({ wsConnect: vi.fn(), wsDisconnect: vi.fn() }));
vi.mock('$lib/state/ui/toast.svelte', () => ({ toastError: vi.fn() }));
vi.mock('$lib/services/dev-gateway-probe', () => ({
  probeDevGateway: async (url: string) =>
    url.endsWith('first') ? { answers: true, version: '1.2.3' } : { answers: false },
}));
import ProfileMenu from './ProfileMenu.svelte';

beforeEach(() => {
  harness.admin = false;
  harness.data = { hosts: { servers: [], channels: [] } };
  harness.transition.mockReset().mockResolvedValue(undefined);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
});
afterEach(cleanup);

describe('avatar simulation interaction', () => {
  it('opens the single role tray from one menu item', async () => {
    harness.data.roleSimulation = {
      ...inactiveSimulation(),
      eligible: true,
      orgId: 'org-a',
      roles: [{ key: 'viewer', name: 'Viewer', selectable: true }],
    };
    render(ProfileMenu);
    await fireEvent.click(screen.getByRole('button', { name: 'Account menu' }));
    const choose = await screen.findByRole('menuitem', { name: 'Simulate a role…' });
    await fireEvent.pointerDown(choose, { pointerType: 'mouse' });
    await fireEvent.pointerUp(choose, { pointerType: 'mouse' });
    await fireEvent.click(choose);
    expect(await screen.findByRole('dialog', { name: 'Simulate a role' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Viewer' })).toBeTruthy();
    expect(harness.transition).not.toHaveBeenCalled();
  });
  it('finishes directly from the highlighted avatar item without opening role selection', async () => {
    harness.data.roleSimulation = {
      ...inactiveSimulation(),
      active: true,
      invalid: true,
      eligible: false,
      orgId: 'org-a',
      roleKey: 'viewer',
      roleName: 'Viewer',
    };
    render(ProfileMenu);
    await fireEvent.click(screen.getByRole('button', { name: /Account menu · Simulating Viewer/ }));
    const finish = await screen.findByRole('menuitem', { name: /Finish simulation/ });
    expect(finish.querySelector('.simulation-finish')).toBeTruthy();
    expect(
      screen.getByRole('menuitem', { name: /Change simulated role/ }).hasAttribute('data-disabled'),
    ).toBe(true);
    await fireEvent.pointerDown(finish, { pointerType: 'mouse' });
    await fireEvent.pointerUp(finish, { pointerType: 'mouse' });
    await fireEvent.click(finish);
    await waitFor(() => expect(harness.transition).toHaveBeenCalledTimes(1));
    expect(harness.transition.mock.calls[0][0]).not.toHaveProperty('roleKey');
    expect(screen.queryByRole('dialog', { name: 'Simulate a role' })).toBeNull();
  });

  it('opens the role-first row with the current role selected without finishing simulation', async () => {
    harness.data.roleSimulation = {
      ...inactiveSimulation(),
      active: true,
      eligible: true,
      orgId: 'org-a',
      roleKey: 'viewer',
      roleName: 'Viewer',
      roles: [
        { key: 'viewer', name: 'Viewer', selectable: true },
        { key: 'staff', name: 'Staff', selectable: true },
      ],
    };
    render(ProfileMenu);
    await fireEvent.click(screen.getByRole('button', { name: /Account menu · Simulating Viewer/ }));
    const finish = await screen.findByRole('menuitem', { name: /Finish simulation/ });
    const edit = screen.getByRole('menuitem', { name: /Change simulated role/ });
    expect(edit.parentElement).toBe(finish.parentElement);
    expect(edit.closest('button')?.parentElement?.closest('button')).toBeNull();
    await fireEvent.pointerDown(edit, { pointerType: 'mouse' });
    await fireEvent.pointerUp(edit, { pointerType: 'mouse' });
    await fireEvent.click(edit);
    expect(await screen.findByRole('dialog', { name: /Change simulated role/ })).toBeTruthy();
    expect((screen.getByRole('radio', { name: 'Viewer' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('button', { name: 'Apply role' }).hasAttribute('disabled')).toBe(true);
    expect(harness.transition).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('radio', { name: 'Staff' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Apply role' }));
    await waitFor(() => expect(harness.transition).toHaveBeenCalledTimes(1));
    expect(harness.transition.mock.calls[0][0]).toMatchObject({
      state: { active: true, roleKey: 'viewer' },
      roleKey: 'staff',
    });
  });
});

it('keeps DEV choices hidden from an organization owner without platform admin access', async () => {
  harness.data = {
    membership: { role: 'owner' },
    hosts: {
      activeChannel: 'dev',
      channels: [{ channel: 'dev', serverId: 'first' }],
      devGateways: [
        { id: 'a', serverId: 'first', name: 'First DEV', url: 'wss://first' },
        { id: 'b', serverId: 'second', name: 'Second DEV', url: 'wss://second' },
      ],
    },
  };
  render(ProfileMenu);
  await fireEvent.click(screen.getByRole('button', { name: 'Account menu' }));
  await screen.findByRole('menu');
  expect(screen.queryByRole('menuitem', { name: /First DEV|Second DEV/ })).toBeNull();
});

it('displays DEV status for a platform administrator and preserves the profile menu keyboard contract', async () => {
  harness.admin = true;
  harness.data = {
    hosts: {
      channels: [{ channel: 'dev', serverId: 'first' }],
      devGateways: [
        { id: 'a', serverId: 'first', name: 'First DEV', url: 'wss://first' },
        { id: 'b', serverId: 'second', name: 'Second DEV', url: 'wss://second' },
      ],
    },
  };
  render(ProfileMenu);
  const opener = screen.getByRole('button', { name: 'Account menu' });
  await fireEvent.click(opener);
  expect(await screen.findByRole('menuitem', { name: /First DEV.*Answering.*1.2.3/ })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: /Second DEV.*Not answering/ })).toBeTruthy();
  await assertPattern(screen.getByRole('menu'), 'menu', { opener });
});
