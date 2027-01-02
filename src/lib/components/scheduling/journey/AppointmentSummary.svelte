<script lang="ts">
  /**
   * The selected appointment at a glance: time, client, services, price. Everything else about it
   * lives in the detail panel below, which repeats none of this; what belongs to one service
   * (minutes, paid, its actions) opens under that service's own line.
   */
  import type { Snippet } from 'svelte';
  import { Badge, Banner } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { formatMoney, formatTime } from '$lib/utils/format';
  import type { BookingDetailPayload } from '../BookingDetailDrawer.svelte';
  import { isInactiveMemberStatus } from '../booking-groups';
  import { bookingStatusLabel } from '../booking-status';
  import { visitHeaderStatus, type VisitRow } from '../visit';
  import { fullWhenInWords } from './when';

  interface Props {
    detail: BookingDetailPayload;
    rows: VisitRow[];
    timeZone: string;
    today: string;
    /** Used when no service says its own. */
    currency: string;
    /** Why the agenda is closed at this time, if it is. */
    closed: string | null;
    /** The rest of a service or product, drawn under its line. */
    serviceLine?: Snippet<[VisitRow]>;
    productLine?: Snippet<[BookingDetailPayload['products'][number]]>;
  }
  let { detail, rows, timeZone, today, currency, closed, serviceLine, productLine }: Props =
    $props();

  const status = $derived(visitHeaderStatus(detail.visit?.members ?? [], detail.booking.status));
  const allOff = $derived(isInactiveMemberStatus(status));

  type Line = {
    key: string;
    title: string;
    price: number | null;
    currency: string;
    /** Cancelled inside a visit that goes on. */
    off: string | null;
    byPackage: boolean;
    row?: VisitRow;
    product?: BookingDetailPayload['products'][number];
  };
  const lines = $derived<Line[]>([
    ...rows.map((r) => ({
      key: r.id,
      title: r.title,
      price: r.price,
      currency: r.currency ?? currency,
      off: !allOff && isInactiveMemberStatus(r.status) ? bookingStatusLabel(r.status) : null,
      byPackage: r.funding === 'grant',
      row: r,
    })),
    ...detail.products.map((p) => ({
      // The shape `productLine` names its buttons after (`svc-title-p-…`).
      key: `p-${p.productId}`,
      title: p.qty === 1 ? p.name : `${p.name} × ${p.qty}`,
      price: p.unitPrice === null ? null : p.unitPrice * p.qty,
      currency,
      off: null,
      byPackage: false,
      product: p,
    })),
  ]);
  const counted = $derived(lines.filter((l) => !l.off && !l.byPackage));
  /** Null when it would be a lie: a price is missing, or the currencies differ. */
  const total = $derived(
    counted.some((l) => l.price === null) || new Set(counted.map((l) => l.currency)).size > 1
      ? null
      : counted.reduce((sum, l) => sum + (l.price ?? 0), 0),
  );

  const sales = $derived(detail.tickets.filter((t) => t.status !== 'voided'));
  const paid = $derived(
    sales.reduce((sum, t) => sum + (Number(t.lineTotal) || 0), 0) || (detail.plan?.paidToDate ?? 0),
  );
  const paidCurrency = $derived(sales[0]?.currency ?? detail.plan?.plan.currency ?? currency);

  function priceText(line: Line): string {
    if (line.byPackage) return m.journey_package();
    if (line.price === null) return m.journey_no_price();
    return line.price === 0 ? m.journey_free() : formatMoney(line.price, line.currency);
  }
</script>

<div class="summary" data-part="summary">
  {#if allOff}
    <Banner tone="danger" label={bookingStatusLabel(status)} class="t-body"
      >{bookingStatusLabel(status)}</Banner
    >
  {/if}
  {#if closed !== null}
    <Banner tone="danger" label={m.cal_closure_title()} class="t-body"
      >{m.cal_closure_title()}: {closed}</Banner
    >
  {/if}

  <p class="t-heading">
    {fullWhenInWords(detail.booking.startTime, timeZone, today)} – {formatTime(
      detail.booking.endTime,
      timeZone,
    )}
  </p>
  <p class="t-title">
    {detail.booking.attendeeName ?? detail.contact?.displayName ?? m.journey_unnamed()}
  </p>
  <ul class="lines">
    {#each lines as line (line.key)}
      <li class:off={line.off}>
        <span class="what" id="svc-title-{line.key}">{line.title}</span>
        <span class="num">{line.off ?? priceText(line)}</span>
        {#if line.row && serviceLine}
          <div class="rest">{@render serviceLine(line.row)}</div>
        {:else if line.product && productLine}
          <div class="rest">{@render productLine(line.product)}</div>
        {/if}
      </li>
    {/each}
    {#if lines.length > 1}
      <li class="total">
        <span>{m.journey_total()}</span>
        <span class="num"
          >{total === null ? m.journey_total_unknown() : formatMoney(total, currency)}</span
        >
      </li>
    {/if}
  </ul>
  {#if paid > 0}
    <Badge variant="semantic" value="success" class="paid"
      >{m.journey_paid({ amount: formatMoney(paid, paidCurrency) })}</Badge
    >
  {/if}
</div>

<style>
  .summary {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .summary > :global(.paid) {
    align-self: flex-start;
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .lines {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--font-size-body);
  }
  .lines li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: var(--space-4);
  }
  .rest {
    grid-column: 1 / -1;
  }
  .what {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .off {
    color: var(--color-text-secondary);
  }
  .off .what {
    text-decoration: line-through;
  }
  .total {
    padding-top: var(--space-2);
    border-top: 1px solid var(--color-border);
    font-weight: 600;
  }
</style>
