<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import { iconSizes } from '$lib/components/ui';

  const { Story } = defineMeta({
    title: 'Components/Channels/ChannelBrandIcon',
    component: ChannelBrandIcon,
    tags: ['autodocs'],
    args: { channel: 'whatsapp', size: iconSizes.lg },
  });
</script>

<Story name="Known brands">
  {#snippet template(args)}
    <div class="flex items-center gap-4">
      <ChannelBrandIcon {...args} />
      <ChannelBrandIcon {...args} channel="telegram" />
      <ChannelBrandIcon {...args} channel="gmail" />
    </div>
  {/snippet}
</Story>

<Story name="Alias and fallback">
  {#snippet template(args)}
    <div class="flex items-center gap-4">
      <ChannelBrandIcon {...args} channel="whatsapp-cloud" />
      <ChannelBrandIcon {...args} channel="custom-transport" />
    </div>
  {/snippet}
</Story>
