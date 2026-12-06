<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Sparkline from '$lib/components/Sparkline.svelte';

  // Daily spend for two weeks, as the workforce cost cards draw it.
  const values = [12, 18, 9, 22, 17, 25, 14, 19, 28, 21, 16, 24, 30, 27];

  const { Story } = defineMeta({
    title: 'Components/Charts/LineSparkline',
    component: Sparkline,
    tags: ['autodocs'],
    args: { values, width: 120, height: 32, ariaLabel: 'Daily spend trend' },
  });
</script>

<Story name="Default">
  {#snippet template(args)}<div class="text-primary"><Sparkline {...args} /></div>{/snippet}
</Story>
