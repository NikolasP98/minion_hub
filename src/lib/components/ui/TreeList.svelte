<script lang="ts" module>
  import * as treeMachine from '@zag-js/tree-view';
  import { normalizeProps } from '@zag-js/svelte';
  import type { Snippet } from 'svelte';

  function connectTree<Node extends object>(service: treeMachine.Service<Node>) {
    return treeMachine.connect(service, normalizeProps);
  }

  export type TreeListApi<Node extends object> = ReturnType<typeof connectTree<Node>>;
  export interface TreeListProps<Node extends object> {
    label: string;
    collection: NonNullable<treeMachine.Props<Node>['collection']>;
    expandedValue?: string[];
    selectedValue?: string[];
    focusedValue?: string | null;
    onExpandedChange?: (details: treeMachine.ExpandedChangeDetails<Node>) => void;
    onSelectionChange?: (details: treeMachine.SelectionChangeDetails<Node>) => void;
    children?: Snippet<[TreeListApi<Node>]>;
  }
</script>

<script lang="ts" generics="Node extends object">
  import { useMachine } from '@zag-js/svelte';
  import { ChevronRight } from 'lucide-svelte';
  import { iconSizes } from '$lib/components/ui';
  import { checkAccessibleName } from './accessible-name';

  let {
    label,
    collection,
    expandedValue = $bindable([]),
    selectedValue = $bindable([]),
    focusedValue = $bindable(null),
    onExpandedChange,
    onSelectionChange,
    children,
  }: TreeListProps<Node> = $props();
  const id = $props.id();
  const service = useMachine(treeMachine.machine as treeMachine.Machine<Node>, () => ({
    id,
    collection,
    expandedValue,
    selectedValue,
    focusedValue,
    onExpandedChange(details) {
      expandedValue = details.expandedValue;
      onExpandedChange?.(details);
    },
    onSelectionChange(details) {
      selectedValue = details.selectedValue;
      onSelectionChange?.(details);
    },
    onFocusChange(details) {
      focusedValue = details.focusedValue;
    },
  }));
  const api = $derived(connectTree(service));
  $effect(() => void checkAccessibleName('TreeList', { ariaLabel: label }));
</script>

{#snippet renderNodes(nodes: Node[], parentPath: number[])}
  {#each nodes as node, index (collection.getNodeValue(node))}
    {@const indexPath = [...parentPath, index]}
    {@const props = { node, indexPath }}
    {#if collection.isBranchNode(node)}
      <div {...api.getBranchProps(props)}>
        <div class="tree-row tree-branch" {...api.getBranchControlProps(props)}>
          <ChevronRight size={iconSizes.sm} aria-hidden="true" />
          <span {...api.getBranchTextProps(props)}>{collection.stringifyNode(node)}</span>
        </div>
        <div class="tree-children" {...api.getBranchContentProps(props)}>
          {@render renderNodes(collection.getNodeChildren(node), indexPath)}
        </div>
      </div>
    {:else}
      <div class="tree-row" {...api.getItemProps(props)}>
        <span {...api.getItemTextProps(props)}>{collection.stringifyNode(node)}</span>
      </div>
    {/if}
  {/each}
{/snippet}

<div {...api.getRootProps()} data-component="tree-list">
  <div {...api.getTreeProps()} aria-labelledby={undefined} aria-label={label}>
    {#if children}
      {@render children(api)}
    {:else}
      {@render renderNodes(collection.getNodeChildren(collection.rootNode), [])}
    {/if}
  </div>
</div>

<style>
  .tree-row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    color: var(--color-text-primary);
    font-size: var(--font-size-caption);
    cursor: pointer;
  }
  .tree-row:hover {
    background: var(--color-surface-2);
  }
  .tree-row:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .tree-row[data-selected] {
    background: var(--color-surface-2);
    font-weight: 600;
  }
  .tree-branch[data-state='open'] > :global(svg) {
    transform: rotate(90deg);
  }
  .tree-children {
    padding-inline-start: var(--space-4);
  }
  .tree-children[hidden] {
    display: none;
  }
</style>
