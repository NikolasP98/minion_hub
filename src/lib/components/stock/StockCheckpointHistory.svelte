<script lang="ts">
  import * as m from '$lib/paraglide/messages';
  import { formatNumber } from '$lib/utils/format';
  import CheckpointNote from './CheckpointNote.svelte';

  let {
    history,
  }: {
    history?: {
      timeZone: string;
      skips: {
        id: number;
        countedAt: Date | string;
        humanId: string;
        item: string;
        warehouse: string;
        qtyDelta: string;
        phase: 'submit' | 'cancel';
      }[];
    } | null;
  } = $props();
</script>

{#if history?.skips.length}
  <section aria-label={m.stock_checkpoint_skips_title()} class="surface-1 history">
    <h2 class="t-label">{m.stock_checkpoint_skips_title()}</h2>
    <ul class="list">
      {#each history.skips as skip (skip.id)}
        <li>
          <span class="t-body"
            >{skip.item} · {skip.warehouse} · {formatNumber(Number(skip.qtyDelta))}</span
          >
          <CheckpointNote
            countedAt={skip.countedAt}
            timeZone={history.timeZone}
            count={skip.humanId}
          />
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .history {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-card);
    border-radius: var(--radius-md);
  }
  .list,
  li {
    display: grid;
    gap: var(--space-1);
  }
</style>
