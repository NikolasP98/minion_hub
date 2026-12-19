<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ChannelCard from '$lib/components/channels/ChannelCard.svelte';
  import { channelState } from '$lib/state/channels';
  import type { Channel } from '$lib/types/channels';

  const account: Channel = {
    id: 'storybook-whatsapp-row',
    serverId: 'storybook',
    type: 'whatsapp',
    source: 'hub',
    label: 'Demo WhatsApp',
    accountId: '•••123',
    credentialsMeta: { phone: '•••123', dmPolicy: 'pairing' },
    status: 'active',
    replies: 'bound',
    allowFrom: ['*'],
    createdAt: 0,
    updatedAt: 0,
  };

  const collection = '/api/servers/storybook/channels';
  const resource = `${collection}/${account.id}`;

  const { Story } = defineMeta({
    title: 'Components/Channels/ChannelCard',
    component: ChannelCard,
    args: { channel: account, serverId: account.serverId, expanded: true },
    beforeEach: () => {
      let saved = { ...account };
      const previous = channelState.channels;
      const originalFetch = globalThis.fetch;
      channelState.channels = [saved];
      globalThis.fetch = async (input, init) => {
        if (input === `${resource}/assignments`) return Response.json({ assignments: [] });
        if (input === collection) return Response.json({ channels: [saved] });
        if (input === resource && init?.method === 'PUT' && typeof init.body === 'string') {
          saved = { ...saved, ...JSON.parse(init.body) };
          return Response.json({ ok: true });
        }
        return originalFetch(input, init);
      };
      return () => {
        globalThis.fetch = originalFetch;
        channelState.channels = previous;
      };
    },
  });
</script>

<Story name="Hub-linked WhatsApp">
  {#snippet template(args)}
    <div class="mx-auto max-w-lg">
      <ChannelCard
        {...args}
        channel={channelState.channels.find((row) => row.id === account.id) ?? account}
        onsave={async (data) => {
          await fetch(resource, { method: 'PUT', body: JSON.stringify(data) });
          const response = await fetch(collection);
          channelState.channels = (await response.json()).channels;
        }}
      />
    </div>
  {/snippet}
</Story>

<Story name="Receive-only WhatsApp">
  {#snippet template(args)}
    <div class="mx-auto max-w-lg">
      <ChannelCard {...args} channel={{ ...account, label: 'NIKO', replies: 'none' }} />
    </div>
  {/snippet}
</Story>
