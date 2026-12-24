<script lang="ts">
  import PageEditor from '$lib/components/custom-pages/PageEditor.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

{#key data.instanceKey + ':' + data.page.revision}
  <PageEditor initial={data.page} />
{/key}
