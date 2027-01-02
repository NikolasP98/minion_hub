<script lang="ts">
  /** `ConsumptionConfirmDialog` as a page draws it: its own frame and a line per row. */
  import ConsumptionConfirmDialog from '../ConsumptionConfirmDialog.svelte';
  let { fetcher }: { fetcher: typeof fetch } = $props();
</script>

<ConsumptionConfirmDialog bookingId="b1" {fetcher} onclose={() => {}} oncompleted={() => {}}>
  {#snippet frame({ body, footer })}
    {@render body()}
    {@render footer()}
  {/snippet}
  {#snippet rowNote(row)}<span>{row.itemName} at {row.warehouseId}</span>{/snippet}
</ConsumptionConfirmDialog>
