// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import ConversationThread, { type ThreadMessage } from './ConversationThread.svelte';

afterEach(cleanup);

const msg = (over: Partial<ThreadMessage>): ThreadMessage => ({
  clientId: 'c-1',
  direction: 'outbound',
  content: 'hola',
  occurredAt: '2026-12-10T15:30:00.000Z',
  accountId: '51900000663',
  senderName: null,
  state: 'sent',
  local: false,
  ...over,
});
const account = { label: 'Recepción', masked: '…663', receiveOnly: false, linked: true };

function mount(props: Partial<Parameters<typeof render>[1] & object> = {}) {
  const handlers = { onsend: vi.fn(), onretry: vi.fn(), onsendagain: vi.fn() };
  render(ConversationThread, {
    props: { messages: [], account, canSend: true, ...handlers, ...props },
  });
  return handlers;
}

const bubbles = () => screen.getAllByTestId('wa-bubble');

describe('ConversationThread bubbles (spec 168 FR-07)', () => {
  it('pending shows Sending, with no Retry', () => {
    mount({ messages: [msg({ state: 'pending', local: true })] });
    const b = bubbles()[0];
    expect(b.dataset.state).toBe('pending');
    expect(within(b).getByText(m.waChat_stateSending())).toBeTruthy();
    expect(within(b).queryByRole('button')).toBeNull();
  });

  it('sent shows Sent and its account', () => {
    mount({ messages: [msg({ state: 'sent' })] });
    const b = bubbles()[0];
    expect(within(b).getByText(m.waChat_stateSent())).toBeTruthy();
    expect(within(b).getByText('…663')).toBeTruthy();
  });

  it('failed shows Retry, which retries the same client ID', async () => {
    const h = mount({ messages: [msg({ clientId: 'c-9', state: 'failed', local: true })] });
    const b = bubbles()[0];
    expect(within(b).getByText(m.waChat_stateFailed())).toBeTruthy();
    expect(within(b).queryByRole('button', { name: m.waChat_sendAgain() })).toBeNull();
    await fireEvent.click(within(b).getByRole('button', { name: m.waChat_retry() }));
    expect(h.onretry).toHaveBeenCalledWith('c-9');
  });

  it('unconfirmed offers Retry and Send again, and Send again needs the warning first', async () => {
    const h = mount({ messages: [msg({ clientId: 'c-7', state: 'unconfirmed' })] });
    const b = bubbles()[0];
    expect(within(b).getByText(m.waChat_stateUnconfirmed())).toBeTruthy();
    await fireEvent.click(within(b).getByRole('button', { name: m.waChat_sendAgain() }));
    expect(h.onsendagain).not.toHaveBeenCalled();
    expect(within(b).getByRole('alert').textContent).toContain(m.waChat_sendAgainWarning());
    await fireEvent.click(within(b).getByRole('button', { name: m.waChat_sendAgainConfirm() }));
    expect(h.onsendagain).toHaveBeenCalledWith('c-7');
    expect(within(b).queryByRole('alert')).toBeNull();
  });

  it('inbound shows the sender and no state or account', () => {
    mount({
      messages: [msg({ direction: 'inbound', state: null, senderName: 'Cliente de prueba' })],
    });
    const b = bubbles()[0];
    expect(b.dataset.state).toBe('inbound');
    expect(within(b).getByText('Cliente de prueba')).toBeTruthy();
    expect(within(b).queryByText('…663')).toBeNull();
  });
});

describe('ConversationThread account line and composer (spec 168 FR-04)', () => {
  it('reads "Sending from <label> · …663"', () => {
    mount();
    expect(screen.getByTestId('wa-sending-from').textContent).toContain(
      m.waChat_sendingFrom({ label: 'Recepción', masked: '…663' }),
    );
  });

  it('adds Receive-only, or Not linked, when they apply', () => {
    mount({ account: { ...account, receiveOnly: true } });
    expect(screen.getByTestId('wa-sending-from').textContent).toContain(m.waChat_receiveOnly());
    cleanup();
    mount({ account: { ...account, receiveOnly: true, linked: false } });
    const line = screen.getByTestId('wa-sending-from').textContent ?? '';
    expect(line).toContain(m.waChat_notLinked());
    expect(line).not.toContain(m.waChat_receiveOnly());
  });

  it('Enter sends the trimmed text and clears the field; Shift+Enter does not', async () => {
    const h = mount();
    const field = screen.getByRole('textbox', { name: m.waChat_composerLabel() });
    await fireEvent.input(field, { target: { value: '  hola  ' } });
    await fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
    expect(h.onsend).not.toHaveBeenCalled();
    await fireEvent.keyDown(field, { key: 'Enter' });
    expect(h.onsend).toHaveBeenCalledWith('hola');
    await tick();
    expect((field as HTMLTextAreaElement).value).toBe('');
  });

  it('without send rights there is no composer and no line', () => {
    mount({ canSend: false, account: null, messages: [msg({ state: 'failed' })] });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('wa-sending-from')).toBeNull();
    expect(
      (screen.getByRole('button', { name: m.waChat_retry() }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
