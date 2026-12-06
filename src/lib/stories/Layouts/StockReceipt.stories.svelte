<script module lang="ts">
  // /stock/entries/new?type=receipt&item=…: the real receipt form with one line.
  // Spec 144: a unit cost far from the item's average warns under the line,
  // and "It's the total" turns the typed amount into the line total.
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import AppShell from './_fixtures/AppShell.svelte';
  import ModuleLayout from '../../../routes/(app)/stock/+layout.svelte';
  import PageBody from '../../../routes/(app)/stock/entries/new/PageBody.svelte';
  import { collapsedRail, pageAt } from './_fixtures/shell';
  import { stockReceiptData } from './_fixtures/stock-integrity';

  const { Story } = defineMeta({
    title: 'Layouts/Stock/Receipt',
    tags: ['autodocs'],
    beforeEach: collapsedRail,
    parameters: {
      layout: 'fullscreen',
      ...pageAt('/stock/entries/new?type=receipt&item=it-vol'),
    },
  });
</script>

<Story name="One line">
  {#snippet template()}
    <AppShell><ModuleLayout><PageBody data={stockReceiptData} /></ModuleLayout></AppShell>
  {/snippet}
</Story>
