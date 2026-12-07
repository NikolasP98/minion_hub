<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Toaster from '$lib/components/layout/Toaster.svelte';
  import CrmFunnel from '$lib/components/crm/CrmFunnel.svelte';
  import CrmHygiene from '$lib/components/crm/CrmHygiene.svelte';
  import CrmSettingsPage from '../../../routes/(app)/crm/settings/PageBody.svelte';

  // The CRM AI actions when the model provider is down (a retired model answers 502).
  // Storybook has no API, so the outage is a fetch stub keyed by URL.
  const realFetch = globalThis.fetch.bind(globalThis);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/funnel/analyze') || url.includes('/api/crm/cleanup/review'))
      return json(502, { message: 'AI analysis failed' });
    if (url.includes('/api/crm/tags/t-down/evaluate'))
      return json(502, { message: 'AI evaluation failed' });
    if (url.includes('/api/crm/tags/t-partial/evaluate'))
      return json(200, { evaluated: 5, matched: 1, applied: 1, failed: 15 });
    return realFetch(input, init);
  }) as typeof fetch;

  const aiTag = (id: string, name: string) => ({
    id,
    name,
    color: null,
    kind: 'ai',
    rule: { description: 'Asked about lip or under-eye fillers' },
  });
  const settingsData = {
    tags: [
      aiTag('t-down', 'Fillers (provider down)'),
      aiTag('t-partial', 'Fillers (one batch failed)'),
    ],
    scope: Promise.resolve({ added: [], available: [], legacy: false }),
    cleanup: Promise.resolve({ fixes: [], groups: [], blanks: [] }),
  };
  const fixes = [
    {
      contactId: 'c1',
      current: 'MARIA DE LOS ANGELES',
      proposed: 'Maria de los Angeles',
      issues: ['case'],
      needsReview: false,
    },
    {
      contactId: 'c2',
      current: '~~Gabi~~',
      proposed: 'Gabi',
      issues: ['symbols'],
      needsReview: true,
    },
  ];

  const { Story } = defineMeta({
    title: 'Components/AI/CRM AI failures',
    parameters: {
      sveltekit_experimental: {
        state: { page: { url: new URL('http://localhost/crm/settings'), data: {} } },
      },
    },
  });
</script>

<Story name="Funnel analyze fails">
  {#snippet template()}
    <div class="w-[40rem]">
      <CrmFunnel
        contactId="c-1"
        customFields={{ _funnel: { stage: 'lead', auto: true } }}
        inbound={4}
      />
    </div>
    <Toaster />
  {/snippet}
</Story>

<Story name="Hygiene AI review fails">
  {#snippet template()}
    <div class="w-[60rem]"><CrmHygiene {fixes} groups={[]} /></div>
    <Toaster />
  {/snippet}
</Story>

<Story name="Tag evaluate fails">
  {#snippet template()}
    <CrmSettingsPage data={settingsData as never} />
  {/snippet}
</Story>
