<script module lang="ts">
  // /stock: the real stock module layout and overview body. Spec 144: the warning
  // line when items' movements don't add up to their stock value, and "View" lists them.
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import AppShell from './_fixtures/AppShell.svelte';
  import ModuleLayout from '../../../routes/(app)/stock/+layout.svelte';
  import PageBody from '../../../routes/(app)/stock/PageBody.svelte';
  import { collapsedRail, pageAt } from './_fixtures/shell';
  import { stockOverviewCleanData, stockOverviewGapsData } from './_fixtures/stock-integrity';

  const { Story } = defineMeta({
    title: 'Layouts/Stock/Overview',
    tags: ['autodocs'],
    beforeEach: collapsedRail,
    parameters: { layout: 'fullscreen', ...pageAt('/stock') },
  });
</script>

<Story name="Items don't add up">
  {#snippet template()}
    <AppShell><ModuleLayout><PageBody data={stockOverviewGapsData} /></ModuleLayout></AppShell>
  {/snippet}
</Story>

<Story name="Everything adds up">
  {#snippet template()}
    <AppShell><ModuleLayout><PageBody data={stockOverviewCleanData} /></ModuleLayout></AppShell>
  {/snippet}
</Story>
