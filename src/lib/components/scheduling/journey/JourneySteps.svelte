<script lang="ts">
  /** The right-hand side of the journey page: what this appointment still needs, one step open. */
  import { page } from '$app/state';
  import { canAct } from '$lib/access/can.svelte';
  import { Button, Link, StepTrail, type StepTrailItem } from '$lib/components/ui';
  import AppointmentCharge, {
    type AppointmentChargeLine,
  } from '$lib/components/pos/AppointmentCharge.svelte';
  import * as m from '$lib/paraglide/messages';
  import { formatMoney, formatNumber } from '$lib/utils/format';
  import type { PosSettingsRead } from '$server/services/pos.service';
  import type { AppointmentEventType } from '../AppointmentForm.svelte';
  import type { BookingDetailPayload } from '../BookingDetailDrawer.svelte';
  import { isInactiveMemberStatus } from '../booking-groups';
  import {
    stockNoteOf,
    stockQty,
    type CompleteResult,
    type ConsumptionRow,
  } from '../consumption-lines';
  import ConsumptionConfirmDialog from '../ConsumptionConfirmDialog.svelte';
  import {
    payableEventFrom,
    visitAnchorId,
    visitHeaderStatus,
    visitSummary,
    type PayableEvent,
    type VisitRow,
  } from '../visit';
  import { chargeKind, journeySteps, type JourneyStep, type JourneyStepId } from './steps';

  interface Props {
    detail: BookingDetailPayload;
    rows: VisitRow[];
    eventTypes: AppointmentEventType[];
    posSettings: PosSettingsRead;
    timeZone: string;
    /** A status for the whole visit (the detail panel owns that write and re-reads after it). */
    onstatus: (status: 'accepted') => Promise<void>;
    /** Something here changed the appointment: re-read it. */
    onchanged: () => Promise<void>;
    ontill: (event: PayableEvent, planId: string | null) => void;
    onnext: () => void;
  }
  let {
    detail,
    rows,
    eventTypes,
    posSettings,
    timeZone,
    onstatus,
    onchanged,
    ontill,
    onnext,
  }: Props = $props();

  const API = '/api/pos/appointments';
  const anchorId = $derived(visitAnchorId(detail) ?? detail.booking.id);
  const sales = $derived(detail.tickets.filter((t) => t.status !== 'voided'));
  const plan = $derived(detail.plan ? { isPaid: detail.plan.isPaid } : null);
  const can = $derived({
    edit: canAct('pos', 'edit') || canAct('pos', 'create'),
    charge: canAct('pos', 'create'),
    book: canAct('pos', 'create'),
  });
  const steps = $derived(
    journeySteps({
      status: visitHeaderStatus(detail.visit?.members ?? [], detail.booking.status),
      rows,
      products: detail.products,
      plan,
      sales: sales.length,
      can,
    }),
  );

  const event = $derived(
    payableEventFrom({
      booking: detail.booking,
      contactPartyId: detail.contact?.partyId ?? null,
      anchorId,
      rows,
      products: detail.products,
    }),
  );
  const typeOf = (id: string) => eventTypes.find((e) => e.id === id);
  const currency = $derived(
    visitSummary(rows).currency ?? typeOf(detail.booking.eventTypeId)?.currency ?? 'PEN',
  );
  const chargeLines = $derived<AppointmentChargeLine[]>(
    chargeKind({ rows, products: detail.products, plan }) !== 'owed'
      ? []
      : [
          ...event.lines.map((l) => ({
            kind: 'service' as const,
            productId: l.productId ?? typeOf(l.eventTypeId)?.productId ?? null,
            bookingId: l.bookingId,
            title: l.title,
            qty: 1,
            unitPrice: rows.find((r) => r.id === l.bookingId)?.price ?? 0,
          })),
          ...(event.products ?? []).map((p) => ({
            kind: 'product' as const,
            productId: p.productId,
            bookingId: p.bookingId,
            title: p.title,
            qty: p.qty,
            unitPrice: detail.products.find((x) => x.productId === p.productId)?.unitPrice ?? 0,
          })),
        ],
  );
  const owed = $derived(chargeLines.reduce((sum, l) => sum + l.qty * l.unitPrice, 0));
  const paidTotal = $derived(sales.reduce((sum, t) => sum + (Number(t.lineTotal) || 0), 0));

  const titles: Record<JourneyStepId, () => string> = {
    confirm: m.journey_step_confirm,
    complete: m.journey_step_complete,
    charge: m.journey_step_charge,
    receipt: m.journey_step_receipt,
    next: m.journey_step_next,
  };
  function title(s: JourneyStep): string {
    if (s.state === 'done' && s.id === 'confirm') return m.journey_step_confirm_done();
    if (s.state === 'done' && s.id === 'complete') return m.journey_step_complete_done();
    return titles[s.id]();
  }
  function summary(s: JourneyStep): string | undefined {
    if (s.state !== 'done' && !s.allowed) return m.journey_not_allowed();
    if (s.id === 'charge')
      return {
        owed: () => m.journey_owed({ amount: formatMoney(owed, currency) }),
        till: () => undefined,
        plan: m.journey_plan,
        paid: () => m.journey_paid({ amount: formatMoney(paidTotal, currency) }),
        package: m.journey_package,
        free: m.journey_free,
      }[s.charge ?? 'free']();
    if (s.id === 'receipt')
      return s.state === 'done'
        ? sales.map((t) => receiptNumber(t)).join(', ')
        : m.journey_receipt_wait();
    return undefined;
  }
  const receiptNumber = (t: BookingDetailPayload['tickets'][number]) =>
    t.emission ? `${t.emission.serie}-${t.emission.correlativo}` : (t.humanId ?? '—');
  function openable(s: JourneyStep): boolean {
    if (s.state !== 'done') return s.allowed && s.id !== 'receipt';
    return s.id === 'receipt' || (s.id === 'complete' && !!detail.accrual?.realizedEntryId);
  }
  const items = $derived(
    steps.map((s) => ({
      ...s,
      title: title(s),
      summary: summary(s),
      openable: openable(s),
    })) satisfies StepTrailItem[],
  );

  /** What the viewer opened or closed by hand; a finished step hands over to the next one. */
  let pinned = $state<{ at: string; id: string | null } | null>(null);
  const progress = $derived(`${anchorId}:${steps.map((s) => s.state).join()}`);
  /** The appointment that was charged on this page: it ends in its receipt, open. */
  let paidHere = $state<string | null>(null);
  const current = $derived(
    (paidHere === anchorId && sales.length
      ? 'receipt'
      : items.find((s) => s.state === 'current' && s.openable)?.id) ?? null,
  );
  const open = $derived(pinned?.at === progress ? pinned.id : current);

  let busy = $state(false);
  async function confirm() {
    busy = true;
    try {
      await onstatus('accepted');
    } finally {
      busy = false;
    }
  }

  // ── Products used ──
  const members = $derived(
    detail.visit?.members
      .filter((mb) => !isInactiveMemberStatus(mb.status) && mb.status !== 'completed')
      .map((mb) => ({ bookingId: mb.id, productId: mb.productId, title: mb.eventTypeTitle })),
  );
  let stockWarning = $state<{ id: string; message: string } | null>(null);
  async function completed(result: CompleteResult) {
    const message = stockNoteOf(result);
    stockWarning = message ? { id: anchorId, message } : null;
    // The one save completed every service of the visit: only the view is behind.
    await onchanged();
  }

  /** `item:warehouse` → units on the shelf, read when the products step shows them. */
  let shelf = $state<Record<string, number>>({});
  const canStock = $derived(page.data.stockEnabled !== false && canAct('stock', 'view'));
  $effect(() => {
    const id = anchorId;
    if (open !== 'complete' || !canStock) return;
    let stale = false;
    void fetch('/api/stock/bins')
      .then((r) => (r.ok ? r.json() : []))
      .then((bins: { itemId: string; warehouseId: string; qty: string }[]) => {
        if (!stale && id === anchorId)
          shelf = Object.fromEntries(
            bins.map((b) => [`${b.itemId}:${b.warehouseId}`, Number(b.qty)]),
          );
      })
      .catch(() => {});
    return () => (stale = true);
  });
  /** What the services above it leave on the shelf for this row. A supply a stock count already
   *  covers takes nothing, so it has no "after". */
  function leftFor(row: ConsumptionRow, all: readonly ConsumptionRow[]): number | undefined {
    const onShelf = shelf[`${row.itemId}:${row.warehouseId}`];
    if (onShelf === undefined || row.checkpoint) return undefined;
    const taken = all
      .slice(0, all.indexOf(row))
      .filter((r) => r.itemId === row.itemId && r.warehouseId === row.warehouseId && !r.checkpoint)
      .reduce((sum, r) => sum + stockQty(r.unitsPerStockUom, r.actual), 0);
    return Math.max(0, onShelf - taken);
  }
  const qty = (n: number) => formatNumber(n, { maximumFractionDigits: 2 });
  const amount = (n: number, uom: string) => `${qty(n)} ${uom}`;
</script>

{#snippet stockNote(row: ConsumptionRow, all: readonly ConsumptionRow[])}
  {@const before = leftFor(row, all)}
  {#if before !== undefined}
    {@const after = before - stockQty(row.unitsPerStockUom, row.actual)}
    {#if after < 0}
      <span class="t-caption short" role="status"
        >{m.journey_stock_short({ before: amount(before, row.uom) })}</span
      >
    {:else}
      <span class="t-caption" data-part="stock-after"
        >{m.journey_stock_after({
          before: qty(before),
          after: amount(after, row.uom),
        })}</span
      >
    {/if}
  {/if}
{/snippet}

<StepTrail
  label={m.journey_steps()}
  steps={items}
  {open}
  ontoggle={(id) => (pinned = { at: progress, id: open === id ? null : id })}
>
  {#snippet content(step)}
    <div class="step">
      {#if step.id === 'confirm'}
        <p class="t-caption">{m.journey_confirm_hint()}</p>
        <Button loading={busy} disabled={busy} onclick={confirm}>{m.journey_step_confirm()}</Button>
      {:else if step.id === 'complete' && step.state === 'done'}
        <Link
          href={`/stock/entries/${detail.accrual?.realizedEntryId}`}
          text={m.journey_view_stock()}
        />
      {:else if step.id === 'complete'}
        <!-- A service added or removed meanwhile is read again, with what it uses. -->
        {#key members?.map((mb) => `${mb.bookingId}:${mb.productId}`).join() ?? anchorId}
          <ConsumptionConfirmDialog
            bookingId={anchorId}
            {members}
            apiBase={API}
            rowNote={canStock ? stockNote : undefined}
            onclose={() => {}}
            oncompleted={completed}
          >
            {#snippet frame({ body, footer })}
              {@render body()}
              {@render footer()}
            {/snippet}
          </ConsumptionConfirmDialog>
        {/key}
      {:else if step.id === 'charge' && step.charge === 'owed'}
        <AppointmentCharge
          lines={chargeLines}
          partyId={event.partyId}
          customerName={event.booking.attendeeName}
          {currency}
          {posSettings}
          {timeZone}
          oncharged={() => {
            paidHere = anchorId;
            return onchanged();
          }}
          ontill={() => ontill(event, null)}
        />
      {:else if step.id === 'charge'}
        <p class="t-caption">{m.journey_till_hint()}</p>
        <Button onclick={() => ontill(event, detail.plan?.plan.id ?? null)}
          >{m.journey_open_till()}</Button
        >
      {:else if step.id === 'receipt'}
        {#each sales as sale (sale.ticketId)}
          <div class="receipt">
            {#if sales.length > 1}<span class="t-label">{receiptNumber(sale)}</span>{/if}
            <ul>
              <!-- Which sale paid which service is only known when there is one. -->
              {#each sales.length === 1 ? rows.filter((r) => r.paid) : [] as r (r.id)}
                <li><span>{r.title}</span></li>
              {/each}
              <li class="total">
                <span>{m.journey_total()}</span>
                <span class="num">{formatMoney(sale.total, sale.currency)}</span>
              </li>
            </ul>
            <Link href={`/pos/tickets/${sale.ticketId}`} text={m.journey_view_receipt()} />
          </div>
        {/each}
      {:else if step.id === 'next'}
        <p class="t-caption">{m.journey_next_hint()}</p>
        <Button variant={step.state === 'current' ? 'primary' : 'outline'} onclick={onnext}
          >{m.journey_next_action()}</Button
        >
      {/if}
    </div>
  {/snippet}
</StepTrail>
{#if stockWarning?.id === anchorId}
  <p class="t-caption short" role="alert">
    {m.journey_stock_warning({ message: stockWarning.message })}
  </p>
{/if}

<style>
  .step {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-3);
  }
  .step > :global(*) {
    max-width: 100%;
  }
  .step > :global([data-component='appointment-charge']),
  .step > :global(.body),
  .receipt {
    width: 100%;
  }
  .short {
    color: var(--color-danger-fg);
  }
  .receipt {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .receipt ul {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .receipt li {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .receipt .total {
    padding-top: var(--space-2);
    border-top: 1px solid var(--color-border);
    font-weight: 600;
  }
  .num {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
</style>
