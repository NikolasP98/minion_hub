// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { tick } from 'svelte';
import type { PartyOption } from '$lib/components/crm/party-picker';
import CustomerPicker from './CustomerPicker.svelte';
import { page } from '../../../../tests/fixtures/pending-submission/page.svelte';

vi.mock('$app/state', () => import('../../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([200, 409])(
  'keeps a new customer selection when a held edit returns %i',
  async (status) => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PATCH' ? pending : Response.json({ updatedAt: 'fixture-version' }),
    );
    vi.stubGlobal('fetch', fetch);
    const a = { id: 'fixture-a', name: 'First selection', docNumber: null, phone9: null };
    const b = {
      id: 'fixture-b',
      name: 'Second selection',
      docNumber: '00000002',
      phone9: '900000002',
      type: 'person',
      email: null,
    } satisfies PartyOption;
    const view = render(CustomerPicker, { props: { partyId: a.id, customerName: a.name } });
    await fireEvent.click(view.getByText(m.pos_customer_add_phone()));
    const input = view.getByRole('textbox', { name: m.party_picker_phone() });
    await fireEvent.input(input, { target: { value: '900000001' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/crm/parties/fixture-a',
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );

    (view.component as unknown as { pick: (option: PartyOption) => void }).pick(b);
    await view.findByText(b.name);
    const json = vi.fn(async () => ({
      phone: '900000001',
      error: 'stale',
      current: { phone9: '900000001', docNumber: '00000001', updatedAt: 'old' },
    }));
    release({ status, ok: status === 200, json } as unknown as Response);
    await waitFor(() => expect(json).toHaveBeenCalled());
    await tick();
    expect(view.queryByText('900000001')).toBeNull();
    expect(view.getByText(b.phone9)).toBeTruthy();
    expect(view.getByText(b.docNumber)).toBeTruthy();
  },
);

it('keeps a draft and admits its save across a refresh in the same organization', async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'PATCH' ? pending : Response.json({ updatedAt: 'fixture-version' }),
  );
  vi.stubGlobal('fetch', fetch);
  const view = render(CustomerPicker, { props: { partyId: 'fixture-a', customerName: 'Fixture' } });
  await fireEvent.click(view.getByText(m.pos_customer_add_phone()));
  const input = view.getByRole('textbox', { name: m.party_picker_phone() });
  await fireEvent.input(input, { target: { value: '900000007' } });

  page.data = { ...page.data };
  await tick();
  expect(view.queryByRole('textbox', { name: m.party_picker_phone() })).toHaveProperty(
    'value',
    '900000007',
  );
  await fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/crm/parties/fixture-a',
      expect.objectContaining({ method: 'PATCH' }),
    ),
  );
  page.data = { ...page.data };
  await tick();
  release(Response.json({ phone: '900000007' }));
  expect(await view.findByText('900000007')).toBeTruthy();
});
