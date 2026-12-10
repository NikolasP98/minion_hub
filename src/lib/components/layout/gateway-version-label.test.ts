import { describe, expect, it } from 'vitest';
import { gatewayVersionLabel } from './gateway-version-label';

describe('gatewayVersionLabel', () => {
  it('prefixes the real version with dev- on the dev channel', () => {
    expect(gatewayVersionLabel('2026.12.9', 'dev')).toBe('dev-2026.12.9');
  });

  it('shows the plain version on prd', () => {
    expect(gatewayVersionLabel('2026.12.9', 'prd')).toBe('2026.12.9');
  });

  it('never prints the gateway\'s bare "dev" fallback as a version', () => {
    expect(gatewayVersionLabel('dev', 'prd')).toBe('PRD');
    expect(gatewayVersionLabel('dev', 'dev')).toBe('dev-?');
    expect(gatewayVersionLabel('dev', null)).toBeNull();
  });

  it('falls back to the channel when the version is missing', () => {
    expect(gatewayVersionLabel(null, 'prd')).toBe('PRD');
    expect(gatewayVersionLabel(undefined, 'dev')).toBe('dev-?');
    expect(gatewayVersionLabel('', null)).toBeNull();
  });

  it('keeps an opaque version string as is, prefixing only on dev', () => {
    expect(gatewayVersionLabel('2026.8.7-dev+63cb76b', 'prd')).toBe('2026.8.7-dev+63cb76b');
    expect(gatewayVersionLabel('2026.8.7-dev+63cb76b', 'dev')).toBe('dev-2026.8.7-dev+63cb76b');
  });

  it('does not double the dev- prefix', () => {
    expect(gatewayVersionLabel('dev-2026.12.9', 'dev')).toBe('dev-2026.12.9');
  });

  it('shows the version when no channel is resolved yet', () => {
    expect(gatewayVersionLabel('2026.12.9', null)).toBe('2026.12.9');
  });
});
