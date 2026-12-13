<script module lang="ts">
  // /crm/[contactId]: the real CRM module layout and record page for one dummy contact.
  // TODO(handoff): ContactChat opens a Supabase realtime channel; without PUBLIC_SUPABASE_* in
  // Storybook it throws inside an $effect (page still renders). Needs a realtime seam or a
  // Storybook-only env stub; see meta spec 2026-11-10-hub-storybook-layers-layouts §Open ends.
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import AppShell from './_fixtures/AppShell.svelte';
  import ModuleLayout from '../../../routes/(app)/crm/+layout.svelte';
  import PageBody from '../../../routes/(app)/crm/[contactId]/PageBody.svelte';
  import CrmContactRecheck from './_fixtures/CrmContactRecheck.svelte';
  import CrmJourneyRecheck from './_fixtures/CrmJourneyRecheck.svelte';
  import { collapsedRail, pageAt, USER } from './_fixtures/shell';
  import { contactData, contactId } from './_fixtures/crm-contact';
  import { expect, mocked, userEvent, waitFor, within } from 'storybook/test';
  import { subscribeMessageCommitted, subscribeModulesChanged } from '$lib/realtime/org-events';

  // Spec 163 slice 2: the committed module hint, fired by the play function.
  let sendModulesChanged: (() => void) | undefined;
  function captureHint() {
    mocked(subscribeMessageCommitted).mockImplementation(() => () => {});
    mocked(subscribeModulesChanged).mockImplementation((_org, _profile, handler) => {
      sendModulesChanged = handler;
      return () => (sendModulesChanged = undefined);
    });
    return () => {
      mocked(subscribeMessageCommitted).mockReset();
      mocked(subscribeModulesChanged).mockReset();
      sendModulesChanged = undefined;
    };
  }

  const hidesOnHint = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const offers = () => canvasElement.querySelector('[data-grid-id="offers"]');
    let reloads = 0;
    const count = () => reloads++;
    window.addEventListener('storybook:invalidate', count);
    // Let the page's own catch-up reload pass first, so only the hint can hide the card.
    await waitFor(() => expect(reloads).toBeGreaterThan(0));
    window.removeEventListener('storybook:invalidate', count);
    await waitFor(() => expect(offers()).not.toBeNull());
    await waitFor(() => expect(sendModulesChanged).toBeDefined());
    offers()!.querySelector<HTMLButtonElement>('button')!.focus();
    window.dispatchEvent(new Event('fixture:pos-switched-off')); // the committed write
    sendModulesChanged!();
    await waitFor(() => expect(offers()).toBeNull());
    await expect(document.activeElement?.id).toBe('crm-contact-title');
  };

  async function checksJourneyAuthority({ canvasElement }: { canvasElement: HTMLElement }) {
    const canvas = within(canvasElement);
    const label = 'Synthetic preview invoice';
    const purchase = { id: 'invoice-preview', label, type: 'purchase', at: null, detail: 'S/ 350' };
    const originalFetch = globalThis.fetch;
    let readSignal: AbortSignal | null | undefined;
    let respond: ((response: Response) => void) | undefined;
    globalThis.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href)
        .pathname;
      if (path === `/api/crm/contacts/${contactId}/journey/analyze` && init?.method === 'POST') {
        readSignal = init.signal;
        return new Promise((resolve) => (respond = resolve));
      }
      return originalFetch(input, init);
    };

    async function refresh(
      name: string,
      finance: boolean,
      owner = 'initial-owner',
      grants: { canAnalyze?: boolean; ownerScope?: string } = {},
    ) {
      window.dispatchEvent(
        new CustomEvent('fixture:journey-recheck', {
          detail: { name, finance, owner, ...grants },
        }),
      );
      await waitFor(() => expect(canvas.getByRole('heading', { name })).toBeVisible());
    }

    async function start() {
      respond = undefined;
      const button = canvas.getByRole('button', { name: 'Analyze', exact: true });
      await expect(button).toBeEnabled();
      button.scrollIntoView({ block: 'center' });
      await userEvent.click(button);
      await waitFor(() => expect(respond).toBeDefined());
    }

    function deliver() {
      respond?.(Response.json({ preview: true, milestones: [purchase] }));
    }

    try {
      await start();
      deliver();
      await waitFor(() => expect(canvas.getByText(label)).toBeVisible());

      await refresh('Same authorized scope', true);
      expect(canvas.getByText(label)).toBeVisible();

      await refresh('Finance access removed', false);
      expect(canvas.queryByText(label)).toBeNull();
      expect(canvas.queryByText('S/ 350')).toBeNull();
      expect(canvas.queryByText('First treatment')).toBeNull();

      await refresh('Finance access restored', true);
      expect(canvas.queryByText(label)).toBeNull();

      await start();
      deliver();
      await waitFor(() => expect(canvas.getByText(label)).toBeVisible());
      await refresh('Contact owner changed', true, 'different-owner');
      expect(canvas.queryByText(label)).toBeNull();
      await refresh('Original contact owner restored', true);
      expect(canvas.queryByText(label)).toBeNull();

      await start();
      const pendingSignal = readSignal;
      await refresh('Pending owner change', true, 'different-owner');
      await refresh('Pending owner restored', true);
      expect(pendingSignal?.aborted).toBe(true);
      deliver();
      await start();
      expect(canvas.queryByText(label)).toBeNull();
      deliver();
      await waitFor(() => expect(canvas.getByText(label)).toBeVisible());

      await refresh('Viewer scoped to owned contacts', true, 'initial-owner', {
        ownerScope: 'initial-owner',
      });
      expect(canvas.queryByText(label)).toBeNull();
      await start();
      deliver();
      await waitFor(() => expect(canvas.getByText(label)).toBeVisible());

      await refresh('Analyze grant removed', true, 'initial-owner', {
        ownerScope: 'initial-owner',
        canAnalyze: false,
      });
      expect(canvas.queryByText(label)).toBeNull();
      expect(canvas.queryByRole('button', { name: 'Analyze', exact: true })).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  const { Story } = defineMeta({
    title: 'Layouts/CRM/Contact',
    tags: ['autodocs'],
    beforeEach: collapsedRail,
    parameters: { layout: 'fullscreen', ...pageAt(`/crm/${contactId}`) },
    args: { canShowOffers: true, useOffersSlot: false },
  });
</script>

{#snippet screen(canShowOffers: boolean, useOffersSlot: boolean)}
  <AppShell>
    <ModuleLayout>
      <PageBody data={{ ...contactData, canShowOffers, useOffersSlot }} />
    </ModuleLayout>
  </AppShell>
{/snippet}

<Story name="Default">
  {#snippet template(args)}{@render screen(args.canShowOffers, args.useOffersSlot)}{/snippet}
</Story>

<Story name="Default · Phone" globals={{ viewport: { value: 'phone', isRotated: false } }}>
  {#snippet template(args)}{@render screen(args.canShowOffers, args.useOffersSlot)}{/snippet}
</Story>

<Story
  name="POS switched off while open"
  parameters={pageAt(`/crm/${contactId}`, { user: { ...USER, supabaseId: 'profile-demo' } })}
  beforeEach={captureHint}
  play={hidesOnHint}
>
  {#snippet template()}
    <AppShell>
      <ModuleLayout>
        <CrmContactRecheck />
      </ModuleLayout>
    </AppShell>
  {/snippet}
</Story>

<Story
  name="Journey preview authority refresh"
  parameters={pageAt(`/crm/${contactId}`, { user: { ...USER, supabaseId: 'profile-demo' } })}
  beforeEach={captureHint}
  play={checksJourneyAuthority}
>
  {#snippet template()}
    <AppShell>
      <ModuleLayout>
        <CrmJourneyRecheck />
      </ModuleLayout>
    </AppShell>
  {/snippet}
</Story>
