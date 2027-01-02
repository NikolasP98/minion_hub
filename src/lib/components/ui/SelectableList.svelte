<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface SelectableListProps<T> {
    /** Accessible name of the list. */
    label: string;
    items: readonly T[];
    /** Stable identity of an item; also what `selected` holds. */
    getKey: (item: T) => string;
    /** Key of the selected item, or null. The host owns it. */
    selected?: string | null;
    /** Click, tap, Enter or Space on a row. Moving with the arrows never selects. */
    onselect: (item: T) => void;
    /** The row's content. No controls inside: a list row is one control. */
    item: Snippet<[T, { selected: boolean }]>;
    /** Shown in place of the list when there is nothing in it. */
    empty?: Snippet;
    class?: string;
  }
</script>

<script lang="ts" generics="T">
  /**
   * A plain list you pick one row from (a client, a conversation, a file). The row's look is the
   * host's `item` snippet; this owns the keyboard, the single tab stop and the selected state.
   * Reach for `DataTable` when rows have columns, sorting or bulk actions.
   */
  import { rovingTarget } from '$lib/a11y/roving';

  let {
    label,
    items,
    getKey,
    selected = null,
    onselect,
    item,
    empty,
    class: cls = '',
  }: SelectableListProps<T> = $props();

  let listEl = $state<HTMLElement | null>(null);
  /** The row that last had focus. Falls back to the selected row, then the first. */
  let focused = $state<string | null>(null);
  const has = (key: string | null) => key !== null && items.some((i) => getKey(i) === key);
  const stop = $derived(
    has(focused) ? focused : has(selected) ? selected : items[0] ? getKey(items[0]) : null,
  );

  // A selection made elsewhere (a calendar, a new record) brings its row into view.
  $effect(() => {
    if (selected !== null)
      listEl
        ?.querySelector(`[data-key="${CSS.escape(selected)}"]`)
        ?.scrollIntoView({ block: 'nearest' });
  });

  function onkeydown(e: KeyboardEvent, row: T) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onselect(row);
      return;
    }
    const rows = [...(listEl?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    const next = rovingTarget(e, rows, e.currentTarget as HTMLElement);
    if (!next) return;
    e.preventDefault();
    next.focus();
  }
</script>

{#if items.length === 0}
  {@render empty?.()}
{:else}
  <ul
    bind:this={listEl}
    class="selectable-list {cls}"
    role="listbox"
    aria-label={label}
    data-component="selectable-list"
  >
    {#each items as row (getKey(row))}
      {@const key = getKey(row)}
      <li
        class="row"
        role="option"
        aria-selected={selected === key}
        tabindex={stop === key ? 0 : -1}
        data-part="row"
        data-key={key}
        onclick={() => onselect(row)}
        onkeydown={(e) => onkeydown(e, row)}
        onfocus={() => (focused = key)}
      >
        {@render item(row, { selected: selected === key })}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .selectable-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    min-height: var(--control-height-touch);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-md);
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background-color var(--duration-fast) var(--ease-standard);
  }
  .row:hover {
    background: var(--color-surface-2);
  }
  .row[aria-selected='true'] {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
</style>
