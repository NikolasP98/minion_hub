// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { SourceEntry } from '$lib/finance/sales-source';
import * as m from '$lib/paraglide/messages';
import SalesSourceSheet from './SalesSourceSheet.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TILL: SourceEntry = { from: '2026-05', source: 'till', taxRate: 0.18 };
function open(props: Partial<{ list: SourceEntry[]; month: string; tillOn: boolean }> = {}) {
  const handlers = { onsaved: vi.fn(), onclose: vi.fn() };
  render(SalesSourceSheet, {
    list: [],
    month: '2026-05',
    today: '2026-06-10',
    tillOn: true,
    taxRate: 0.18,
    ...props,
    ...handlers,
  });
  return handlers;
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const answer = (status: number, body: unknown) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

it('says which months change, warns about the change, and sends the list it was opened with', async () => {
  const fetch = answer(200, [TILL]);
  const { onsaved, onclose } = open();
  expect(screen.getByText('Until April 2026')).toBeTruthy();
  expect(screen.getByText('From May 2026')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain(m.fin_source_to_till_warn());

  await fireEvent.click(button(m.common_save()));
  await vi.waitFor(() => expect(onsaved).toHaveBeenCalledOnce());
  expect(onclose).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
    source: 'till',
    from: '2026-05',
    expected: [],
  });
});

it('saves nothing when the choice changes nothing', () => {
  open({ list: [TILL], month: '2026-06' });
  expect(screen.getByText(m.fin_source_same())).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  expect(button(m.common_save()).disabled).toBe(true);
});

it('names the closed month that stops the choice', async () => {
  answer(409, { error: 'closed', code: 'period_locked', month: '2026-05' });
  const { onclose } = open();
  await fireEvent.click(button(m.common_save()));
  expect((await screen.findByRole('alert')).textContent).toContain('May 2026 is closed');
  expect(onclose).not.toHaveBeenCalled();
});

it('offers only the invoices while the till is off', async () => {
  open({ list: [TILL], tillOn: false });
  expect(button(m.fin_source_till()).disabled).toBe(true);
  expect(screen.getByText(m.fin_source_error_till_off())).toBeTruthy();
  expect(screen.getByText(m.fin_source_every_month())).toBeTruthy();
  expect(button(m.common_save()).disabled).toBe(false);
});
