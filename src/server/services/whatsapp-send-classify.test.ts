import { describe, expect, it } from 'vitest';
import { classifySendResult } from './whatsapp-send-classify';

const fail = (message: string) => classifySendResult({ ok: false, error: new Error(message) });
const okFalse = (body: object) => fail(`gateway channels.send failed: ${JSON.stringify(body)}`);

describe('classifySendResult (spec 168 contract 2)', () => {
  it('rule 1: a failure after dispatch is unknown', () => {
    expect(fail('gateway RPC timeout (request sent)')).toEqual({ outcome: 'unknown' });
    expect(fail('gateway WS closed before response (request sent)')).toEqual({
      outcome: 'unknown',
    });
    expect(fail('read ECONNRESET (request sent)')).toEqual({ outcome: 'unknown' });
  });

  it('rule 2: a failure before dispatch is refused for connect', () => {
    for (const message of [
      'gateway connect failed: {"code":"UNAUTHORIZED"}',
      'gateway RPC timeout',
      'gateway WS closed before response',
      'connect ECONNREFUSED',
    ])
      expect(fail(message)).toEqual({ outcome: 'refused', reason: 'connect' });
  });

  it('rule 3: INVALID_REQUEST or FORBIDDEN is refused as invalid', () => {
    expect(okFalse({ code: 'INVALID_REQUEST', message: 'to required' })).toEqual({
      outcome: 'refused',
      reason: 'invalid',
    });
    expect(okFalse({ code: 'FORBIDDEN', message: 'missing scope' })).toEqual({
      outcome: 'refused',
      reason: 'invalid',
    });
  });

  it('rule 4: UNAVAILABLE with no listener is refused as no_listener', () => {
    expect(
      okFalse({
        code: 'UNAVAILABLE',
        message: 'Error: No active WhatsApp Web listener (account: 51900000663).',
      }),
    ).toEqual({ outcome: 'refused', reason: 'no_listener' });
    expect(
      okFalse({ code: 'UNAVAILABLE', message: 'whatsapp cannot send messages on this gateway' }),
    ).toEqual({ outcome: 'refused', reason: 'no_listener' });
  });

  it('rule 5: success with an empty messageId is refused as empty_text', () => {
    expect(classifySendResult({ ok: true, value: { messageId: '' } })).toEqual({
      outcome: 'refused',
      reason: 'empty_text',
    });
  });

  it('rule 6: any other success is accepted', () => {
    expect(classifySendResult({ ok: true, value: { messageId: 'wamid.1' } })).toEqual({
      outcome: 'accepted',
      messageId: 'wamid.1',
    });
    expect(classifySendResult({ ok: true, value: {} })).toEqual({
      outcome: 'accepted',
      messageId: null,
    });
  });

  it('rule 7: any other ok:false answer is unknown', () => {
    expect(okFalse({ code: 'UNAVAILABLE', message: 'Error: socket hang up' })).toEqual({
      outcome: 'unknown',
    });
  });

  it('an unparsable ok:false body is unknown', () => {
    expect(fail('gateway channels.send failed: not json')).toEqual({ outcome: 'unknown' });
  });
});
