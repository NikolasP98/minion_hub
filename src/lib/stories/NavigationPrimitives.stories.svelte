<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { collection } from '@zag-js/tree-view';
  import { Stepper, TreeList } from '$lib/components/ui';

  const { Story } = defineMeta({ title: 'Foundations/NavigationPrimitives' });

  const steps = [{ title: 'Identity' }, { title: 'Skills and tools' }, { title: 'Review' }];
  interface FileEntry {
    id: string;
    title: string;
    children?: FileEntry[];
  }
  const exampleFiles = collection<FileEntry>({
    nodeToValue: (node) => node.id,
    nodeToString: (node) => node.title,
    rootNode: {
      id: 'root',
      title: 'Root',
      children: [
        {
          id: 'source',
          title: 'Source',
          children: [{ id: 'config', title: 'config.json' }],
        },
        { id: 'readme', title: 'README.md' },
      ],
    },
  });
</script>

<Story name="Steps">
  {#snippet template()}
    <div class="max-w-lg">
      <Stepper label="Agent setup" {steps}>
        {#snippet children(api)}
          {#each steps as item, index (item.title)}
            <div class="p-3" {...api.getContentProps({ index })}>{item.title} settings</div>
          {/each}
        {/snippet}
      </Stepper>
    </div>
  {/snippet}
</Story>

<Story name="Files">
  {#snippet template()}
    <div class="max-w-sm">
      <TreeList label="Example agent files" collection={exampleFiles} />
    </div>
  {/snippet}
</Story>
