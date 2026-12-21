<script lang="ts">
  import * as m from '$lib/paraglide/messages';
  import type { SendReceipt } from '$lib/chat/off-send-receipts.svelte';
  let { lines }: { lines: readonly SendReceipt[] } = $props();
</script>

{#each lines as line (line.id)}
  <p
    class="t-caption px-3 py-2 text-muted-foreground"
    data-send-receipt={line.status}
    role="status"
  >
    {#if line.status === 'sent'}{m.plugin_send_sent()}
    {:else if line.status === 'unknown'}{m.plugin_send_unknown()}
    {:else if line.reason}{m.plugin_send_not_sent_reason({ reason: line.reason })}
    {:else}{m.plugin_send_not_sent()}{/if}
  </p>
{/each}
