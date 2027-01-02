// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { displayedGatewayTarget } from '$lib/dev-gateway-selection';
import { applyUpdateStatus } from '$lib/state/gateway/update-state.svelte';
import { page } from '../../../../tests/fixtures/pending-submission/page.svelte';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('$app/state', () => import('../../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$lib/state/ui/toast.svelte', () => ({ toastError, toastSuccess: vi.fn() }));
vi.mock('$lib/state/gateway/connection.svelte', () => ({ conn: { connected: true } }));
vi.mock('$lib/state/gateway/gateway-data.svelte', () => ({ gw: {} }));
vi.mock('$lib/state/features/hosts.svelte', () => ({ getActiveHost: () => null }));
vi.mock('$lib/state/config/config.svelte', () => ({
  configState: {},
  ensureConfigLoaded: vi.fn(),
  getField: () => undefined,
  restartState: {},
}));

import GatewayUpdateCard from './GatewayUpdateCard.svelte';

const orgId = 'org-a';
const original = 'gateway-a';
const alternate = 'gateway-b';
let gateway: string;
let statusGateway: string | undefined;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/gateway/fleet-update') return Response.json({ active: false });
  if (init?.method === 'POST') {
    const body = JSON.parse(String(init.body));
    return Response.json({}, { status: body.gatewayId === gateway ? 200 : 409 });
  }
  return Response.json({ orgId, gatewayId: statusGateway, current: statusGateway ?? 'legacy' });
});
const checks = () =>
  fetchMock.mock.calls.filter(
    ([url, init]) => url === '/api/gateway/update' && init?.method === 'POST',
  );

beforeEach(() => {
  toastError.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  gateway = original;
  statusGateway = original;
  Object.assign(page.data, {
    hosts: { activeChannel: 'dev', channels: [{ channel: 'dev', gatewayId: original }] },
  });
  displayedGatewayTarget(page.data);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('package Check now', () => {
  it('blocks a B status after routing switches from A to B and back to A', async () => {
    const initial = render(GatewayUpdateCard);
    await screen.findByText(`v${original}`);
    initial.unmount();

    gateway = alternate;
    statusGateway = alternate;
    render(GatewayUpdateCard);
    await screen.findByText(`v${alternate}`);
    gateway = original;

    await fireEvent.click(screen.getByRole('button', { name: m.gateway_update_checkNow() }));
    expect(checks()).toHaveLength(0);
    expect(toastError).toHaveBeenCalledWith(m.gateway_target_reload());
    expect(screen.getByText(`v${alternate}`)).toBeTruthy();
  });

  it('uses the pair from a newer shared status snapshot', async () => {
    render(GatewayUpdateCard);
    await screen.findByText(`v${original}`);
    applyUpdateStatus({ orgId, gatewayId: alternate, current: alternate });
    await screen.findByText(`v${alternate}`);

    await fireEvent.click(screen.getByRole('button', { name: m.gateway_update_checkNow() }));
    expect(checks()).toHaveLength(0);
    expect(toastError).toHaveBeenCalledWith(m.gateway_target_reload());
  });

  it('checks the package when status and the captured pair agree', async () => {
    render(GatewayUpdateCard);
    await screen.findByText(`v${original}`);
    await fireEvent.click(screen.getByRole('button', { name: m.gateway_update_checkNow() }));
    expect(checks()).toHaveLength(1);
    expect(JSON.parse(String(checks()[0]?.[1]?.body))).toEqual({
      action: 'check',
      orgId,
      gatewayId: original,
    });
  });

  it('keeps package checks working with legacy status metadata in a singleton org', async () => {
    statusGateway = undefined;
    Object.assign(page.data, { hosts: { singleGateway: true } });
    render(GatewayUpdateCard);
    await screen.findByText('vlegacy');
    await fireEvent.click(screen.getByRole('button', { name: m.gateway_update_checkNow() }));
    expect(checks()).toHaveLength(1);
    expect(JSON.parse(String(checks()[0]?.[1]?.body))).toEqual({
      action: 'check',
      orgId,
      gatewayId: original,
    });
  });
});
