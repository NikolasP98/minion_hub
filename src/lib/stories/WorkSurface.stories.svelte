<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import {
    Button,
    MorphPanel,
    SelectableList,
    StepTrail,
    type StepTrailItem,
  } from '$lib/components/ui';

  const { Story } = defineMeta({ title: 'Foundations/WorkSurface' });

  const files = [
    { id: 'plan', name: 'Launch plan', note: 'Changed today' },
    { id: 'budget', name: 'Budget', note: 'Changed yesterday' },
    { id: 'notes', name: 'Interview notes', note: 'Changed last week' },
  ];
  const steps: StepTrailItem[] = [
    { id: 'draft', title: 'Draft written', state: 'done', openable: false },
    { id: 'review', title: 'Review', state: 'current', summary: '2 comments open' },
    { id: 'publish', title: 'Publish', state: 'upcoming', summary: 'Ready after the review' },
  ];
</script>

<script lang="ts">
  let selected = $state<string | null>('budget');
  let step = $state<string | null>('review');
  let open = $state(false);
  let card = $state<HTMLElement | null>(null);
</script>

<Story name="Selectable list">
  {#snippet template()}
    <div class="max-w-xs">
      <SelectableList
        label="Files"
        items={files}
        getKey={(f) => f.id}
        {selected}
        onselect={(f) => (selected = f.id)}
      >
        {#snippet item(f)}
          <span class="t-body block">{f.name}</span>
          <span class="t-caption">{f.note}</span>
        {/snippet}
      </SelectableList>
    </div>
  {/snippet}
</Story>

<Story name="Step trail">
  {#snippet template()}
    <div class="max-w-sm">
      <StepTrail
        label="Steps to publish"
        {steps}
        open={step}
        ontoggle={(id) => (step = step === id ? null : id)}
      >
        {#snippet content(s)}<p class="t-body">What to do for “{s.title}”.</p>{/snippet}
      </StepTrail>
    </div>
  {/snippet}
</Story>

<Story name="Morph panel">
  {#snippet template()}
    <div class="grid h-64 max-w-lg">
      <MorphPanel {open} origin={() => card}>
        {#snippet base()}
          <div class="p-6">
            <div class="surface-2 inline-block rounded-md p-3" bind:this={card}>
              <Button size="sm" onclick={() => (open = true)}>Open the details</Button>
            </div>
          </div>
        {/snippet}
        <div class="p-6">
          <p class="t-body">The details grow out of the card and go back into it.</p>
          <Button size="sm" variant="outline" onclick={() => (open = false)}>Back</Button>
        </div>
      </MorphPanel>
    </div>
  {/snippet}
</Story>
