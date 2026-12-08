<script lang="ts">
  import NumberInput, { type NumberInputDraft } from '../NumberInput.svelte';

  let { seed }: { seed?: NumberInputDraft } = $props();
  let draft = $state<NumberInputDraft | undefined>();
  $effect(() => {
    draft = seed;
  });
</script>

<NumberInput label="Draft" binding="draft" bind:draft />
<output data-testid="draft">{typeof draft}:{draft}</output>
