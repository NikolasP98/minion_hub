<script lang="ts">
  import TableBlock from '$lib/components/sandbox/blocks/TableBlock.svelte';
  import type { ConversionPreview } from '$lib/custom-pages/conversion';
  import * as m from '$lib/paraglide/messages';
  import PageRuntime from './PageRuntime.svelte';

  let { conversion }: { conversion: ConversionPreview } = $props();
</script>

{#if conversion.kind === 'ready'}
  <p class="t-body">{m.custom_pages_conversion_match()}</p>
  <div class="comparison">
    <section class="original" aria-labelledby="conversion-original">
      <h2 class="t-title" id="conversion-original">{m.custom_pages_conversion_original()}</h2>
      {#each conversion.document.components as component (component.id)}
        {#if component.kind === 'select'}
          <p class="t-caption">{component.label} · {conversion.snapshot.values[component.id]}</p>
        {/if}
      {/each}
      <TableBlock {...conversion.source} />
    </section>
    <section class="candidate" aria-labelledby="conversion-candidate">
      <h2 class="t-title" id="conversion-candidate">{m.custom_pages_conversion_candidate()}</h2>
      <PageRuntime
        id=""
        revision={1}
        document={conversion.document}
        snapshot={conversion.snapshot}
      />
    </section>
  </div>
{:else if conversion.kind === 'manual'}
  <p class="t-body">{m.custom_pages_conversion_manual()}</p>
  <ul class="list-disc ps-5">
    {#each conversion.blocks as block (block.id)}<li>{block.title}</li>{/each}
  </ul>
{:else if conversion.kind === 'empty'}
  <p class="t-body">{m.custom_pages_conversion_empty()}</p>
{:else if conversion.kind === 'large'}
  <p class="t-body">{m.custom_pages_conversion_large()}</p>
{:else if conversion.kind === 'failed'}
  <p class="t-body">{m.custom_pages_read_failed()}</p>
{:else}
  <p class="t-body">{m.custom_pages_dataset_forbidden()}</p>
{/if}

<style>
  .comparison {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-section);
    margin-block: var(--space-section);
  }
  @media (min-width: 768px) {
    .comparison {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  .original,
  .candidate {
    display: grid;
    align-content: start;
    gap: var(--space-3);
    min-width: 0;
    padding: var(--space-card);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-lg);
    background: var(--color-surface-1);
  }
</style>
