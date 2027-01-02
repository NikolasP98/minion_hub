import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayedGatewayTarget } from './dev-gateway-selection';

const layout = (orgId: string | null, gatewayId?: string) => ({
  activeOrgId: orgId,
  hosts: { activeChannel: 'dev', channels: [{ channel: 'dev', gatewayId }] },
});

afterEach(() => vi.unstubAllGlobals());

describe('document gateway target', () => {
  it('does not capture browser authority on the server', () => {
    vi.stubGlobal('document', undefined);
    expect(displayedGatewayTarget(layout('server-org', 'server-gateway'))).toEqual({});
    vi.stubGlobal('document', {});
    expect(displayedGatewayTarget(layout('browser-org', 'browser-gateway'))).toEqual({
      orgId: 'browser-org',
      gatewayId: 'browser-gateway',
    });
  });

  it('omits both fields until the first complete layout arrives', () => {
    vi.stubGlobal('document', {});
    expect(displayedGatewayTarget(layout('org-a'))).toEqual({});
    expect(displayedGatewayTarget(layout(null, 'gateway-a'))).toEqual({});
    expect(displayedGatewayTarget(layout('org-a', 'gateway-a'))).toEqual({
      orgId: 'org-a',
      gatewayId: 'gateway-a',
    });
  });

  it('keeps the first pair during an in-place refresh and reads a new pair after reload', () => {
    vi.stubGlobal('document', {});
    const original = displayedGatewayTarget(layout('org-a', 'gateway-a'));
    expect(displayedGatewayTarget(layout('org-a', 'gateway-b'))).toBe(original);
    expect(displayedGatewayTarget(layout('org-b', 'gateway-c'))).toBe(original);
    expect(displayedGatewayTarget(layout(null))).toBe(original);

    vi.stubGlobal('document', {});
    expect(displayedGatewayTarget(layout('org-b', 'gateway-c'))).toEqual({
      orgId: 'org-b',
      gatewayId: 'gateway-c',
    });
  });
});
