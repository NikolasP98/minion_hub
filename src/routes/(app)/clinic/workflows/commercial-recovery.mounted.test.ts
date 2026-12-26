// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import Commercial from './Commercial.svelte';

const invalidate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/forms', () => ({ enhance: () => {}, deserialize: JSON.parse }));
vi.mock('$app/navigation', () => ({ invalidateAll: invalidate }));

const scope = 'fixture-commercial-scope';
const request = 'f430e13d-6790-49ba-a46e-75ab086ecf92';
const caseId = '5f6ec7a7-d1ca-4475-b0c3-84a869f03dc4';
const storageKey = `minion.clinic.receipt.${scope}`;
const props: ComponentProps<typeof Commercial> = {
  receiptScope: scope,
  requestId: 'e0acce4c-9783-45fa-be7b-d98d9d15b055',
  rowId: 'd0a0ce4c-9783-45fa-be7b-d98d9d15b066',
  now: '2026-01-10T12:00:00Z',
  selected: {
    id: caseId,
    domain: 'commercial',
    name: 'Synthetic patient',
    contactId: 'contact',
    origin: null,
    creator: 'profile',
    revision: 3,
    body: { offers: [], lines: [], payments: [], movements: [], followUps: [], closedLines: [] },
  },
  role: 'commercial',
  handleCash: true,
  prices: [],
  options: [],
  summary: null,
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  invalidate.mockClear();
});

it('recovers the same committed commercial request after remount without sending a command', async () => {
  sessionStorage.setItem(storageKey, request);
  const fetchMock = vi.fn(
    async () => new Response(JSON.stringify({ type: 'success', data: { committed: true } })),
  );
  vi.stubGlobal('fetch', fetchMock);
  render(Commercial, props);
  await screen.findByText(m.clinic_flow_receipt_confirmed());
  expect(fetchMock).toHaveBeenCalledOnce();
  const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(path).toBe('?/commercialReceipt');
  expect(Array.from((init.body as FormData).entries())).toEqual([
    ['caseId', caseId],
    ['requestId', request],
  ]);
  expect(invalidate).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

it('keeps an unconfirmed request locked and isolates markers between scopes', async () => {
  sessionStorage.setItem(storageKey, request);
  const fetchMock = vi.fn(
    async () => new Response(JSON.stringify({ type: 'success', data: { committed: false } })),
  );
  vi.stubGlobal('fetch', fetchMock);
  const other = render(Commercial, { ...props, receiptScope: 'another-scope' });
  expect(fetchMock).not.toHaveBeenCalled();
  other.unmount();
  render(Commercial, props);
  await screen.findByText(m.clinic_flow_receipt_unknown());
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(invalidate).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(storageKey)).toBe(request);
});

it('keeps the pending request through cancellation and clears it only after verified terminal discard', async () => {
  sessionStorage.setItem(storageKey, request);
  const respond = (data: object) => new Response(JSON.stringify({ type: 'success', data }));
  const fetchMock = vi
    .fn<(path: string, init: RequestInit) => Promise<Response>>()
    .mockImplementationOnce(async () => respond({ committed: false }))
    .mockImplementationOnce(async () => respond({ committed: false, discarded: true }));
  vi.stubGlobal('fetch', fetchMock);
  render(Commercial, props);
  await screen.findByText(m.clinic_flow_receipt_unknown());
  const label = m.clinic_flow_discard_request();
  const discard = screen.getByRole<HTMLButtonElement>('button', { name: label });
  await waitFor(() => expect(discard.disabled).toBe(false));
  await fireEvent.click(discard);
  const prompt = await screen.findByRole('alertdialog', { name: label });
  await fireEvent.click(within(prompt).getByRole('button', { name: m.common_cancel() }));
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(storageKey)).toBe(request);
  await fireEvent.click(screen.getByRole('button', { name: label }));
  await fireEvent.click(
    within(await screen.findByRole('alertdialog', { name: label })).getByRole('button', {
      name: label,
    }),
  );
  await screen.findByText(m.clinic_flow_receipt_discarded());
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1][0]).toBe('?/commercialReceipt');
  expect(Array.from((fetchMock.mock.calls[1][1].body as FormData).entries())).toEqual([
    ['caseId', caseId],
    ['requestId', request],
    ['decision', 'discard'],
  ]);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});
