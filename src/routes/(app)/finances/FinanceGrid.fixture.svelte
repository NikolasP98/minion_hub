<script lang="ts">
  import type { Snippet } from 'svelte';

  let { items, cell }: { items: { id: string }[]; cell: Snippet<[string]> } = $props();
</script>

{#each items.filter(({ id }) => id === 'revenue' || id === 'k-discount') as { id } (id)}
  {@render cell(id)}
{/each}
