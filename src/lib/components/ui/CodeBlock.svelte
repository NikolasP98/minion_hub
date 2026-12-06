<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { FieldName } from '@minion-stack/ui';

  export type CodeBlockPresentation = 'block' | 'bare';
  export type CodeBlockProps = FieldName & {
    presentation?: CodeBlockPresentation;
    class?: string;
    /** Keep a long line on one line with horizontal scrolling by default. */
    wrap?: boolean;
  } & ({ code: string; children?: Snippet } | { code?: string; children: Snippet });
</script>

<script lang="ts">
  import { checkAccessibleName } from './accessible-name';

  let {
    code,
    children,
    label,
    ariaLabel,
    labelledBy,
    'aria-label': nativeLabel,
    'aria-labelledby': nativeLabelledBy,
    presentation = 'block',
    wrap = false,
    class: cls = '',
  }: CodeBlockProps = $props();
  const name = $derived(nativeLabel ?? ariaLabel ?? label);
  const nameFrom = $derived(nativeLabelledBy ?? labelledBy);
  $effect(() => void checkAccessibleName('CodeBlock', { ariaLabel: name, labelledBy: nameFrom }));
</script>

<pre
  role="region"
  aria-label={name}
  aria-labelledby={nameFrom}
  class:code-block={presentation === 'block'}
  class:wrap
  class={cls}
  data-component="code-block"><code
    >{#if children}{@render children()}{:else}{code}{/if}</code
  ></pre>

<style>
  .code-block {
    margin: 0;
    overflow: auto;
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    padding: var(--space-3);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  .wrap {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
