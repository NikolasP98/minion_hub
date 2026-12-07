<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import NodeConfigPanel from '$lib/components/flow-editor/nodes/NodeConfigPanel.svelte';
  import { flowEditorState } from '$lib/state/features/flow-editor.svelte';
  import type { FlowNode } from '$lib/state/features/flow-editor.svelte';

  // The flow editor's node inspector over the canvas, here for a schedule node.
  const seed = async () => {
    flowEditorState.nodes = [
      {
        id: 'n-schedule',
        type: 'schedule',
        position: { x: 0, y: 0 },
        data: { label: 'Every morning', config: {} },
      } as FlowNode,
    ];
    flowEditorState.configNodeId = 'n-schedule';
  };

  const { Story } = defineMeta({
    title: 'Components/Overlays/NodeConfigPanel',
    component: NodeConfigPanel,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '560px' } } },
  });
</script>

<Story name="Schedule node" play={seed}>
  {#snippet template()}
    <div style="position: relative; height: 520px; border: 1px dashed var(--color-border);">
      <NodeConfigPanel />
    </div>
  {/snippet}
</Story>
