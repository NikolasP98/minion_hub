import { describe, expect, it } from 'vitest';
import { gatewayVersionLabel } from './gateway-version-label';

describe('gatewayVersionLabel', () => {
  it('marks a cached version disconnected, then restores the channel indication on reconnect', () => {
    const disconnected = gatewayVersionLabel('2026.8.7', 'dev', false);
    expect(disconnected?.dev).toBe(false);
    expect(disconnected?.title.toLowerCase()).toContain('disconnected');
    const reconnected = gatewayVersionLabel('2026.8.7', 'dev', true);
    expect(reconnected).toMatchObject({ text: '2026.8.7', dev: true });
    expect(reconnected?.title).toBe('2026.8.7 (dev gateway)');
  });
  it('shows the same opaque version on both channels; dev is marked, not prefixed', () => {
    expect(gatewayVersionLabel('2026.8.7+63cb76b', 'prd')).toEqual({
      text: '2026.8.7+63cb76b',
      title: '2026.8.7+63cb76b (production gateway)',
      dev: false,
    });
    expect(gatewayVersionLabel('2026.8.7+63cb76b', 'dev')).toEqual({
      text: '2026.8.7+63cb76b',
      title: '2026.8.7+63cb76b (dev gateway)',
      dev: true,
    });
    expect(gatewayVersionLabel('2026.8.7', 'prd')?.text).toBe('2026.8.7');
  });

  it('never prints the gateway\'s bare "dev" fallback as a version', () => {
    expect(gatewayVersionLabel('dev', 'prd')).toEqual({
      text: 'version unknown',
      title: 'version unknown (production gateway)',
      dev: false,
    });
    expect(gatewayVersionLabel('dev', 'dev')).toMatchObject({ text: 'version unknown', dev: true });
    expect(gatewayVersionLabel('dev', null)).toBeNull();
  });

  it('says the version is unknown when the gateway sends none', () => {
    expect(gatewayVersionLabel(null, 'prd')?.text).toBe('version unknown');
    expect(gatewayVersionLabel(undefined, 'dev')).toMatchObject({
      text: 'version unknown',
      dev: true,
    });
    expect(gatewayVersionLabel('', null)).toBeNull();
  });

  it('shows the version when no channel is resolved yet', () => {
    expect(gatewayVersionLabel('2026.8.7+63cb76b', null)).toEqual({
      text: '2026.8.7+63cb76b',
      title: '2026.8.7+63cb76b',
      dev: false,
    });
  });
});
