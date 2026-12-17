<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export type CollapsiblePresentation = 'panel' | 'bare';
  export type CollapsibleProps = {
    /** The disclosure's accessible name and fallback summary content. */
    label: string;
    summary?: Snippet;
    children: Snippet;
    open?: boolean;
    /** Shared name gives a set of disclosures native mutually exclusive behavior. */
    group?: string;
    presentation?: CollapsiblePresentation;
    class?: string;
    summaryClass?: string;
    [key: string]: unknown;
  };
</script>

<script lang="ts">
  import { checkAccessibleName } from './accessible-name';
  let {
    label,
    summary,
    children,
    open = $bindable(false),
    group,
    presentation = 'panel',
    class: cls = '',
    summaryClass = '',
    ...rest
  }: CollapsibleProps = $props();
  $effect(() => void checkAccessibleName('Collapsible', { label }));
</script>

<details
  {...rest}
  bind:open
  name={group}
  class:panel={presentation === 'panel'}
  class={cls}
  data-component="collapsible"
>
  <summary aria-label={label} class={summaryClass}>
    {#if summary}{@render summary()}{:else}{label}{/if}
  </summary>
  {@render children()}
</details>

<style>
  .panel {
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    background: var(--color-surface-1);
    padding: var(--space-3);
  }
  .panel summary {
    cursor: pointer;
    color: var(--color-text-primary);
  }
</style>
