<script lang="ts">
  import type { PageData } from './$types';
  import DataSource from '$lib/components/ui/DataSource.svelte';
  import PageBody from './PageBody.svelte';

  let { data }: { data: PageData } = $props();
</script>

<DataSource value={data.journey} module="pos">
  {#snippet children(body)}
    <DataSource value={data.posSettings} module="pos">
      {#snippet children(posSettings)}
        <PageBody data={body} {posSettings} />
      {/snippet}
    </DataSource>
  {/snippet}
</DataSource>
