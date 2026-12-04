<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ChannelStatusPill from '$lib/components/channels/ChannelStatusPill.svelte';
  import type { Channel } from '$lib/types/channels';

  // A linked WhatsApp account as the gateway snapshot maps it (ChannelsTab.svelte).
  const linked: Channel = {
    id: 'gw:whatsapp:51900000738',
    serverId: 'srv-1',
    type: 'whatsapp',
    label: 'Front desk',
    credentialsMeta: { phone: '+51900000738' },
    status: 'inactive',
    createdAt: 0,
    updatedAt: 0,
    source: 'gateway',
    gwEnabled: true,
    gwConfigured: true,
    gwLinked: true,
    gwRunning: true,
    gwConnected: true,
  };
  const ch = (over: Partial<Channel>): Channel => ({ ...linked, ...over });

  const { Story } = defineMeta({
    title: 'Components/Channels/ChannelStatusPill',
    component: ChannelStatusPill,
    tags: ['autodocs'],
  });
</script>

<!-- Hover or focus a pill to open its detail tooltip. -->
<Story name="Live">
  {#snippet template()}<ChannelStatusPill channel={ch({})} />{/snippet}
</Story>

<Story name="Same number on another gateway">
  {#snippet template()}
    <ChannelStatusPill
      channel={ch({
        gwRunning: false,
        gwConnected: false,
        gwDuplicateOf: 'faces/51900000738',
        gwLastError: 'Same number as faces/51900000738, not started',
      })}
    />
  {/snippet}
</Story>

<Story name="Same number, long gateway and account names">
  {#snippet template()}
    <div class="w-72">
      <ChannelStatusPill
        size="sm"
        channel={ch({
          gwRunning: false,
          gwConnected: false,
          gwDuplicateOf: 'faces-sculptors-production/pairing-9f1c2a7e-4b1d-4c1e-9a55-0d6f2f0c1e11',
        })}
      />
    </div>
  {/snippet}
</Story>

<Story name="Needs relink (WhatsApp logged it out)">
  {#snippet template()}
    <ChannelStatusPill
      channel={ch({
        gwRunning: false,
        gwConnected: false,
        gwNeedsRelink: true,
        gwLastError: 'Logged out — re-link required (scan a fresh QR).',
      })}
    />
  {/snippet}
</Story>

<Story name="Error">
  {#snippet template()}
    <ChannelStatusPill channel={ch({ gwRunning: false, gwLastError: 'Connection closed (500)' })} />
  {/snippet}
</Story>
