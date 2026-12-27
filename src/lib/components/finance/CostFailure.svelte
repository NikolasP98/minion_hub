<script lang="ts">
  import { Banner } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';

  let { text }: { text: string } = $props();
</script>

<!-- Last in a cost sheet: brought into view, with room below for the floating assistant. -->
<div class="failure" {@attach (node) => node.scrollIntoView({ block: 'end' })}>
  <Banner tone="danger" urgent ariaLabel={m.common_error()}>{text}</Banner>
</div>

<style>
  .failure {
    padding-bottom: calc(var(--control-height-touch) + var(--space-8));
  }
</style>
