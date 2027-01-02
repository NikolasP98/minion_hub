<script lang="ts" module>
  // Shape of a single menu row. Exported so the barrel and consumers can type
  // their item arrays. A row is either a real selectable item, or — when
  // `divider` is true — a horizontal separator (other fields ignored).
  // Module-scoped so every Dropdown instance gets a UNIQUE id. (Was an
  // instance-level `let nextId = 0`, so all instances collided on
  // `ui-dropdown-0` → Zag's positioner anchored to the wrong element and menus
  // rendered at the page's top-left. Surfaces only with ≥2 dropdowns per page.)
  let _dropdownSeq = 0;

  export interface DropdownItem {
    value: string;
    label: string;
    /** Optional leading lucide icon component. */
    icon?: any;
    disabled?: boolean;
    /** Render a separator row instead of a selectable item. */
    divider?: boolean;
    /** Destructive styling (red text). */
    danger?: boolean;
    /** Keep the menu open after selecting this item (default: close). */
    closeOnSelect?: boolean;
    /** Render as an <a> linking here instead of a select-only button. */
    href?: string;
    /** Accessible action name when a custom row primarily displays state. */
    ariaLabel?: string;
  }
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as menu from '@zag-js/menu';
  import { useMachine, normalizeProps } from '@zag-js/svelte';
  import { portalInLayer } from './portal-in-layer';
  import { registerLayer } from './floating-layer.svelte';

  type Placement = 'top' | 'bottom' | 'left' | 'right';

  interface Props {
    /** Trigger button content (rendered inside the Zag-wired <button>). */
    trigger: Snippet;
    items: DropdownItem[];
    onSelect?: (value: string) => void;
    onOpenChange?: (open: boolean) => void;
    placement?: Placement;
    /** Optional custom item renderer (overrides the default row markup). */
    item?: Snippet<[{ item: DropdownItem; highlighted: boolean }]>;
    /** Passthrough class for the floating content panel. */
    class?: string;
  }

  let {
    trigger,
    items,
    onSelect,
    onOpenChange,
    placement = 'bottom',
    item: itemSnippet,
    class: cls = '',
  }: Props = $props();

  const menuId = `ui-dropdown-${_dropdownSeq++}`;

  const service = useMachine(menu.machine as any, () => ({
    id: menuId,
    positioning: { placement: `${placement}-start` as any },
    onOpenChange: ({ open }: { open: boolean }) => onOpenChange?.(open),
    onSelect({ value }: { value: string }) {
      onSelect?.(value);
    },
  }));
  const api = $derived(menu.connect(service as any, normalizeProps));

  // Zag tracks which item is highlighted on the machine state; expose it so a
  // custom `item` snippet can mirror the default highlight styling.
  const highlightedValue = $derived((api as any).highlightedValue as string | null);

  // One floating layer at a time (see `floating-layer.svelte.ts`): registered
  // while OPEN, not while mounted — the positioner below is always in the DOM
  // and only `hidden` when closed.
  let positionerEl = $state<HTMLElement | null>(null);
  let triggerEl = $state<HTMLElement | null>(null);

  /** Tab leaves the menu: it closes and focus continues from the trigger, in either
   *  direction. (The menu is portalled to the end of the page, so Tab had nowhere to go.) */
  function leaveOnTab(e: KeyboardEvent) {
    if (e.key !== 'Tab') return;
    // Zag otherwise vetoes Tab from its menu container. Keep the native default
    // so the browser can advance (or reverse) from the trigger we just focused.
    e.stopImmediatePropagation();
    triggerEl?.focus();
    api.setOpen(false);
  }

  function routeOpenTriggerKey(e: KeyboardEvent) {
    if (!api.open) return;
    if (e.key === 'Tab') {
      api.setOpen(false);
      return;
    }
    // Focus can remain on the trigger in the native top layer. In that case
    // Zag's trigger maps a second Enter to ArrowDown instead of selection.
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') api.setOpen(false);
    else service.send({ type: 'ENTER' });
  }
  $effect(() => {
    if (!api.open || !positionerEl) return;
    return registerLayer(positionerEl);
  });
</script>

<button
  bind:this={triggerEl}
  {...api.getTriggerProps()}
  onkeydowncapture={routeOpenTriggerKey}
  class="inline-flex items-center bg-transparent border-none p-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-focus-ring rounded-[var(--radius-md)]"
>
  {@render trigger()}
</button>

<!-- `popover="manual"` + `portalInLayer`: portalled out of its host, and shown in the
     browser top layer while open. A menu opened from inside another panel (FilterChip's
     "…" menu) is shown later, so it paints above that panel without a z-index tier.
     Stays unconditionally mounted (never `{#if api.open}`): `ProfileMenu.test.ts`'s SSR
     assertions expect a closed menu's items in the server HTML, hidden only by the
     `hidden` attribute (`getContentProps()`'s `hidden: !open`). -->
<div
  bind:this={positionerEl}
  popover="manual"
  use:portalInLayer={api.open}
  {...api.getPositionerProps()}
>
  <div
    {...api.getContentProps()}
    onkeydowncapture={leaveOnTab}
    class="min-w-40 surface-3 rounded-[var(--radius-md)] p-1 focus-ring-none {cls}"
  >
    {#each items as it (it.value)}
      {#if it.divider}
        <div {...api.getSeparatorProps()} class="my-1 h-px bg-[var(--hairline)]"></div>
      {:else}
        <!-- tabindex -1: the menu is ONE tab stop; Zag moves the highlight with
             aria-activedescendant while focus stays on the menu itself. -->
        <svelte:element
          this={it.href ? 'a' : 'button'}
          href={it.href}
          aria-label={it.ariaLabel}
          {...api.getItemProps({
            value: it.value,
            disabled: it.disabled,
            closeOnSelect: it.closeOnSelect,
          })}
          tabindex={-1}
          class="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-sm text-left no-underline bg-transparent border-none cursor-pointer focus-ring-none transition-colors
            data-[highlighted]:bg-foreground/[0.06]
            data-[disabled]:opacity-40 data-[disabled]:cursor-not-allowed
            {it.danger ? 'text-destructive' : 'text-foreground'}"
        >
          {#if itemSnippet}
            {@render itemSnippet({ item: it, highlighted: highlightedValue === it.value })}
          {:else}
            {#if it.icon}
              {@const Icon = it.icon}
              <Icon size={14} class={it.danger ? 'text-destructive' : 'text-muted-foreground'} />
            {/if}
            <span class="flex-1">{it.label}</span>
          {/if}
        </svelte:element>
      {/if}
    {/each}
  </div>
</div>
