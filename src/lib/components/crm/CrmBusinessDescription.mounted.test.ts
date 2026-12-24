// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import * as m from '$lib/paraglide/messages';

const h = vi.hoisted(() => ({ invalidate: vi.fn(async () => {}), canEdit: true }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ invalidate: h.invalidate }));
vi.mock('$lib/state/features/permissions.svelte', () => ({
  can: (key: string) => key === 'settings:manage' && h.canEdit,
}));
import CrmBusinessDescription from './CrmBusinessDescription.svelte';

let fetcher: ReturnType<typeof vi.fn>;
const field = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const save = () => screen.getByRole('button', { name: m.common_save() });

beforeEach(() => {
  h.canEdit = true;
  h.invalidate.mockClear();
  fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CrmBusinessDescription', () => {
  it('saves the text with one request and refreshes only the settings', async () => {
    fetcher.mockResolvedValue(
      new Response(JSON.stringify({ businessDescription: 'a bakery' }), { status: 200 }),
    );
    render(CrmBusinessDescription, { description: '' });
    expect(save().hasAttribute('disabled')).toBe(true); // nothing to save yet
    await fireEvent.input(field(), { target: { value: ' a bakery ' } });
    await fireEvent.click(save());
    await waitFor(() => expect(h.invalidate).toHaveBeenCalledWith('crm:settings'));
    expect(field().value).toBe('a bakery');
    expect(fetcher).toHaveBeenCalledTimes(1); // in particular, no analysis call
    const [url, init] = fetcher.mock.calls[0];
    expect([url, init.method, init.body]).toEqual([
      '/api/crm/settings',
      'PUT',
      JSON.stringify({ businessDescription: ' a bakery ' }),
    ]);
  });

  it('a refused save says so and keeps the draft', async () => {
    fetcher.mockResolvedValue(new Response('{}', { status: 500 }));
    render(CrmBusinessDescription, { description: 'old' });
    await fireEvent.input(field(), { target: { value: 'new' } });
    await fireEvent.click(save());
    expect((await screen.findByRole('alert')).textContent).toBe(m.crm_business_save_failed());
    expect(field().value).toBe('new');
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('limits the length and says that it applies to new analyses', () => {
    render(CrmBusinessDescription, { description: 'x' });
    expect(field().maxLength).toBe(200);
    expect(screen.getByText(m.crm_business_hint())).toBeTruthy();
  });

  it('is read-only for anyone who is not an owner or administrator', () => {
    h.canEdit = false;
    render(CrmBusinessDescription, { description: 'a bakery' });
    expect(field().readOnly).toBe(true);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(m.crm_business_read_only())).toBeTruthy();
  });
});
