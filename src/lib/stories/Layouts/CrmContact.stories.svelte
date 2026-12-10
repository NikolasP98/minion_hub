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
  import { collapsedRail, pageAt, USER } from './_fixtures/shell';
  import { contactData, contactId } from './_fixtures/crm-contact';
  import { expect, mocked, waitFor } from 'storybook/test';
  import {
    subscribeMessageCommitted,
    subscribeModulesChanged,
  } from '$lib/realtime/org-events';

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
