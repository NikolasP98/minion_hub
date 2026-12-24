<script lang="ts">
  import * as m from '$lib/paraglide/messages';

  let { stopped }: { stopped: boolean } = $props();
</script>

<!-- Always mounted: screen readers announce text added to a live region, not a region that arrives filled. -->
<p
  role="status"
  class={stopped ? 'px-2 py-1 t-caption text-[var(--color-text-secondary)]' : 'sr-only'}
>
  {#if stopped}{m.chat_stoppedBeforeAnswer()}{/if}
</p>
