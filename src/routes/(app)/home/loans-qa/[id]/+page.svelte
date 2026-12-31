<script lang="ts">
  import PageRuntime from '$lib/components/custom-pages/PageRuntime.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<section class="flex flex-col gap-4 p-4">
  <h1 class="t-heading">{data.page.title}</h1>
  {#key data.instanceKey}
    <PageRuntime
      id={data.page.id}
      revision={data.page.revision}
      document={data.page.document}
      commandEndpoint={'/api/dev/loans-pack/' + data.page.id}
    />
  {/key}
</section>
