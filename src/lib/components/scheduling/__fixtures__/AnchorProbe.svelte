<script lang="ts" module>
  /** Stand-in for `BookingCalendar` in page-plumbing tests (HC-016B): renders
   *  the `anchor` prop it receives, reports a fixed anchor as it unmounts
   *  (the renderer's own contract: `onanchor` fires on settle and destroy),
   *  and exposes the `ondate` callback as a button. The pages also import
   *  these names from the real module. */
  export const CALENDAR_DROP_MIME = 'application/x-minion-calendar-drop';
  export interface CalendarAnchor {
    firstDay: string;
    scrollTop: number;
  }
  export const PROBE_ANCHOR: CalendarAnchor = { firstDay: '2026-09-09', scrollTop: 300 };
</script>

<script lang="ts">
  import { groupBookings, type BookingBox } from '../booking-groups';
  import type { CalendarBooking } from '../calendar-window';
  import { onDestroy } from 'svelte';
  import { Button } from '$lib/components/ui';
  let {
    anchor,
    onanchor,
    ondate,
    bookings = [],
    oncontextmenu,
  }: {
    anchor?: CalendarAnchor;
    onanchor?: (a: CalendarAnchor) => void;
    ondate: (date: string, opts?: { silent?: boolean }) => void;
    bookings?: CalendarBooking[];
    oncontextmenu?: (box: BookingBox, at: { x: number; y: number }) => void;
    [key: string]: unknown;
  } = $props();
  const boxes = $derived(groupBookings(bookings));
  const visit = $derived(boxes.find((box) => box.members.length > 1) ?? boxes[0]);
  onDestroy(() => onanchor?.(PROBE_ANCHOR));

  export function displayMenu() {
    return null;
  }

  export function pickDisplay() {
    return false;
  }
</script>

<div data-probe data-anchor={JSON.stringify(anchor ?? null)}>
  <Button variant="ghost" data-probe-ondate onclick={() => ondate('2026-09-15')}>ondate</Button>
  {#if oncontextmenu && visit}
    <Button variant="ghost" onclick={() => oncontextmenu?.(visit, { x: 5, y: 5 })}>
      Open visit menu
    </Button>
  {/if}
</div>
