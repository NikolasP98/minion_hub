import { describe, expect, it } from 'vitest';
import { mergePageThread, type LocalBubble, type ServerThreadRow } from './thread-merge';

const t = (minute: number) => Date.UTC(2026, 11, 10, 15, minute);
const row = (over: Partial<ServerThreadRow>): ServerThreadRow => ({
  clientId: 'r',
  direction: 'inbound',
  content: 'hola',
  occurredAt: t(0),
  accountId: '51900000663',
  senderName: 'Cliente',
  sendState: null,
  ...over,
});
const local = (over: Partial<LocalBubble>): LocalBubble => ({
  clientId: 'l',
  accountId: '51900000663',
  chatId: '+51911111111',
  content: 'respuesta',
  occurredAt: new Date(t(5)).toISOString(),
  state: 'pending',
  ...over,
});

describe('mergePageThread (spec 168 plan, "Thread merge")', () => {
  it('an unconfirmed bubble and a sent bubble with recorded: false survive a refetch', () => {
    const merged = mergePageThread(
      [row({ clientId: 'in-1' })],
      [
        local({ clientId: 'u', state: 'unconfirmed' }),
        local({ clientId: 's', state: 'sent', occurredAt: new Date(t(6)).toISOString() }),
      ],
    );
    expect(merged.map((m) => [m.clientId, m.state, m.local])).toEqual([
      ['in-1', null, false],
      ['u', 'unconfirmed', true],
      ['s', 'sent', true],
    ]);
  });

  it('a terminal local state is never replaced by the server row; the server text is shown', () => {
    const merged = mergePageThread(
      [
        row({ clientId: 'x', direction: 'outbound', sendState: 'unknown', content: 'stored' }),
        row({ clientId: 'y', direction: 'outbound', sendState: 'sent', occurredAt: t(1) }),
      ],
      [local({ clientId: 'x', state: 'sent' }), local({ clientId: 'y', state: 'failed' })],
    );
    expect(merged.map((m) => [m.clientId, m.state, m.content])).toEqual([
      ['x', 'sent', 'stored'],
      ['y', 'failed', 'hola'],
    ]);
  });

  it('orders oldest first, whatever order the server sent', () => {
    const merged = mergePageThread(
      [row({ clientId: 'new', occurredAt: t(9) }), row({ clientId: 'old', occurredAt: t(1) })],
      [local({ clientId: 'mid', occurredAt: new Date(t(5)).toISOString() })],
    );
    expect(merged.map((m) => m.clientId)).toEqual(['old', 'mid', 'new']);
  });
});
