import { describe, expect, it } from 'vitest';
import { redactGatewayCredential } from './redact-gateway-credential';

describe('forwarded user JWT observability boundary', () => {
  it.each(['x-minion-user-jwt', 'X-Minion-User-JWT'])(
    'removes %s from errors and transactions without mutating their input',
    (header) => {
      const event = {
        request: { headers: { [header]: 'private-token', accept: 'application/json' } },
        message: 'unavailable',
      };
      const result = redactGatewayCredential(event);
      expect(result.request.headers).toEqual({ accept: 'application/json' });
      expect(JSON.stringify(result)).not.toContain('private-token');
      expect(event.request.headers[header]).toBe('private-token');
    },
  );
  it('drops the body of a sale void, and of nothing else', () => {
    const event = (url: string) => ({
      request: { url, headers: { accept: 'application/json' }, data: '{"reason":"Private words"}' },
    });
    const id = '11111111-1111-4111-8111-111111111111';
    const path = `/api/pos/tickets/${id}/void`;
    for (const url of [path, `https://hub.test${path}`, `https://hub.test${path}/?x=1`])
      expect(JSON.stringify(redactGatewayCredential(event(url)))).not.toContain('Private words');
    for (const url of [
      'https://hub.test/api/pos/tickets',
      `https://hub.test/api/pos/settings?next=${path}`,
      `https://hub.test/api/pos/settings#${path}`,
    ]) {
      const other = event(url);
      expect(redactGatewayCredential(other).request.data).toBe(other.request.data);
    }
  });
  it('retains non-request diagnostics', () => {
    const event = { message: 'startup' };
    expect(
      redactGatewayCredential(
        event as typeof event & { request?: { headers?: Record<string, string> } },
      ),
    ).toBe(event);
  });
});
