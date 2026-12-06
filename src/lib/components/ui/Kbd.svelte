<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export type KbdPresentation = 'keycap' | 'bare';
  export type KbdProps = {
    presentation?: KbdPresentation;
    class?: string;
  } & ({ text: string; children?: Snippet } | { text?: string; children: Snippet });
</script>

<script lang="ts">
  const { presentation = 'keycap', class: cls = '', children, text }: KbdProps = $props();
</script>

<kbd class:keycap={presentation === 'keycap'} class={cls} data-component="kbd">
  {#if children}{@render children()}{:else}{text}{/if}
</kbd>

<style>
  .keycap {
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
    padding-inline: var(--space-1);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-xs);
    background: var(--color-surface-3);
    color: var(--color-text-secondary);
    font: var(--font-weight-medium) var(--font-size-label) / var(--line-height-compact)
      var(--font-mono);
  }
</style>
