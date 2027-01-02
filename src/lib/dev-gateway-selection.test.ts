import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayedGatewayTarget, gatewayTargetForDisplay } from './dev-gateway-selection';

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

describe('displayed gateway agreement', () => {
  it('allows the complete matching pair and rejects a different org or gateway', () => {
    vi.stubGlobal('document', {});
    const data = layout('org-a', 'gateway-a');
    const target = displayedGatewayTarget(data);
    expect(gatewayTargetForDisplay(data, target)).toBe(target);
    expect(gatewayTargetForDisplay(data, { orgId: 'org-a', gatewayId: 'gateway-b' })).toBeNull();
    expect(gatewayTargetForDisplay(data, { orgId: 'org-b', gatewayId: 'gateway-a' })).toBeNull();
  });

  it('keeps the singleton fallback for incomplete metadata without accepting a known mismatch', () => {
    vi.stubGlobal('document', {});
    const data = layout('org-a', 'gateway-a');
    const singleton = { ...data, hosts: { ...data.hosts, singleGateway: true } };
    const target = displayedGatewayTarget(singleton);
    expect(gatewayTargetForDisplay(singleton, {})).toBe(target);
    expect(gatewayTargetForDisplay(singleton, { orgId: 'org-a' })).toBe(target);
    expect(gatewayTargetForDisplay(singleton, { gatewayId: 'gateway-b' })).toBeNull();
    expect(gatewayTargetForDisplay(data, {})).toBeNull();
  });
});
