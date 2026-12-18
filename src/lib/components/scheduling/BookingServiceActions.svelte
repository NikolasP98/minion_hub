<script lang="ts">
  import {
    ChevronDown,
    ChevronUp,
    MoreHorizontal,
    RefreshCw,
    Replace,
    Trash2,
    Undo2,
    Ungroup,
  } from 'lucide-svelte';
  import { Dropdown, iconSizes } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';

  interface Props {
    service: string;
    busy: boolean;
    first: boolean;
    last: boolean;
    onlyService: boolean;
    removeBlocked: boolean;
    onreorder: (direction: -1 | 1) => void;
    onseparate: () => void;
    onremove: () => void;
    oncorrect?: () => void;
    onadopt?: () => void;
    /** "Deshacer completado": present only for a completed service the user may undo. */
    onundo?: () => void;
  }

  let {
    service,
    busy,
    first,
    last,
    onlyService,
    removeBlocked,
    onreorder,
    onseparate,
    onremove,
    oncorrect,
    onadopt,
    onundo,
  }: Props = $props();

  const items = $derived([
    ...(oncorrect
      ? [{ value: 'correct', label: m.sched_correction_title(), icon: RefreshCw, disabled: busy }]
      : []),
    ...(onadopt
      ? [{ value: 'adopt', label: m.sched_correction_adopt(), icon: Replace, disabled: busy }]
      : []),
    ...(onundo
      ? [{ value: 'undo', label: m.sched_undo_complete(), icon: Undo2, disabled: busy }]
      : []),
    {
      value: 'up',
      label: m.sched_detail_service_move_up(),
      icon: ChevronUp,
      disabled: busy || first,
    },
    {
      value: 'down',
      label: m.sched_detail_service_move_down(),
      icon: ChevronDown,
      disabled: busy || last,
    },
    {
      value: 'separate',
      label: m.sched_detail_service_separate(),
      icon: Ungroup,
      disabled: busy || onlyService,
    },
    {
      value: 'remove',
      label: m.sched_detail_service_remove(),
      icon: Trash2,
      danger: true,
      disabled: busy || removeBlocked,
    },
  ]);

  function select(value: string) {
    if (busy) return;
    if (value === 'correct') oncorrect?.();
    if (value === 'adopt') onadopt?.();
    if (value === 'undo') onundo?.();
    if (value === 'up' && !first) onreorder(-1);
    if (value === 'down' && !last) onreorder(1);
    if (value === 'separate' && !onlyService) onseparate();
    if (value === 'remove' && !removeBlocked) onremove();
  }
</script>

<Dropdown {items} class="booking-service-menu max-w-56" onSelect={select}>
  {#snippet trigger()}
    <span class="service-menu-trigger">
      <MoreHorizontal size={iconSizes.sm} aria-hidden="true" />
      <span class="sr-only">{m.sched_detail_service_actions({ service })}</span>
    </span>
  {/snippet}
  {#snippet item({ item: option })}
    {@const Icon = option.icon}
    {#if Icon}<Icon size={iconSizes.sm} class="shrink-0" aria-hidden="true" />{/if}
    <span>
      {option.label}
      {#if option.value === 'remove' && removeBlocked}
        <span class="block t-caption booking-remove-reason"
          >{m.sched_detail_service_remove_blocked()}</span
        >
      {/if}
    </span>
  {/snippet}
</Dropdown>

<style>
  .service-menu-trigger {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: var(--control-height-xs);
    min-block-size: var(--control-height-xs);
    color: var(--color-text-secondary);
  }
  /* The action is disabled, but its explanation still needs normal text contrast. */
  :global(.booking-service-menu [aria-disabled='true']:has(.booking-remove-reason)) {
    opacity: 1;
    color: var(--color-text-disabled);
  }
  .booking-remove-reason {
    color: var(--color-text-secondary);
  }
  @media (pointer: coarse), (max-width: 767.98px) {
    .service-menu-trigger {
      min-inline-size: var(--control-height-touch);
      min-block-size: var(--control-height-touch);
    }
    :global(.booking-service-menu [role='menuitem']) {
      min-block-size: var(--control-height-touch);
    }
  }
</style>
