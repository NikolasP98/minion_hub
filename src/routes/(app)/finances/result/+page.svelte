<script lang="ts">
  import type { PageData } from './$types';
  import PageBody from './PageBody.svelte';

  let { data }: { data: PageData } = $props();
</script>

<PageBody result={data.result} />
