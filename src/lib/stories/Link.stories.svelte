<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { Link } from '$lib/components/ui';
  import { ArrowUpRight } from 'lucide-svelte';
  import { iconSizes } from '$lib/components/ui/icon-sizes';

  const { Story } = defineMeta({ title: 'Foundations/Link' });
</script>

<Story name="Inline">
  {#snippet template()}
    <p class="t-body">
      Follow the <Link href="#review-date" text="review date" /> for this request.
    </p>
    <p id="review-date" class="t-caption">Review on Monday.</p>
  {/snippet}
</Story>

<Story name="Record action">
  {#snippet template()}
    <Link presentation="bare" href="#record" aria-label="Open record" class="text-link">
      <ArrowUpRight size={iconSizes.md} aria-hidden="true" />
    </Link>
    <p id="record" class="t-caption">Demo record</p>
  {/snippet}
</Story>
