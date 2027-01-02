<script lang="ts">
  import type { PageData } from './$types';
  import DataSource from '$lib/components/ui/DataSource.svelte';
  import PageBody from './PageBody.svelte';
  let { data }: { data: PageData } = $props();
</script>

<DataSource value={data.stock} module="stock">
  {#snippet children(body)}{#key body.occurrence.id}<PageBody data={body} />{/key}{/snippet}
</DataSource>
