<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAnchorAttributes } from 'svelte/elements';

  export type LinkPresentation = 'inline' | 'bare';
  type LinkAttributes = Pick<
    HTMLAnchorAttributes,
    | 'aria-current'
    | 'aria-describedby'
    | 'aria-label'
    | 'aria-labelledby'
    | 'class'
    | 'hreflang'
    | 'id'
    | 'onclick'
    | 'onkeydown'
    | 'onpointerdown'
    | 'referrerpolicy'
    | 'rel'
    | 'target'
    | 'title'
  > & {
    download?: string | boolean;
    [attribute: `data-${string}`]: string | number | boolean | undefined;
  };
  export type LinkProps = LinkAttributes & {
    href: string;
    presentation?: LinkPresentation;
  } & ({ text: string; children?: Snippet } | { text?: string; children: Snippet });
</script>

<script lang="ts">
  let {
    href,
    target,
    rel,
    children,
    text,
    presentation = 'inline',
    class: cls,
    ...rest
  }: LinkProps = $props();
</script>

<a
  {...rest}
  {href}
  {target}
  rel={rel ?? (target === '_blank' ? 'noopener noreferrer' : undefined)}
  class:inline-link={presentation === 'inline'}
  class={cls}
  data-component="link"
>
  {#if children}{@render children()}{:else}{text}{/if}
</a>

<style>
  .inline-link {
    color: var(--color-link);
    text-decoration: underline;
    text-underline-offset: var(--space-0-5);
  }
</style>
