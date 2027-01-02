<script module lang="ts">
  import { CheckoutMoneyDraftError, checkoutLineState, type MoneyDraft } from './checkout-money';

  // Narrow local mirror of pos.service.ts SellableRow — client components don't
  // import $server/* runtime modules (same convention as ShiftBanner.svelte).
  export interface SellCartSellable {
    productId: string;
    code: string;
    name: string;
    category: string | null;
    unitPrice: number | null;
    active: boolean;
    /** Mirrors SellableRow.kind — 'bundle' rides in the cart as ONE priced
     *  line; expanding it into its children happens at stock-issue time, not
     *  here (a bundle's price is its own, not the sum of its parts). */
    kind: 'product' | 'service' | 'bundle';
    stockQty: number | null;
    hasMapping: boolean;
  }

  export interface CartLine {
    sellable: SellCartSellable;
    qty: MoneyDraft;
    unitPrice: MoneyDraft | null;
    discount: MoneyDraft;
    /** Set when the line rings up a completed appointment (POS "Cobrar" handoff). */
    bookingId?: string | null;
    bookingServiceChange?: { fromProductId: string; originalUnitPrice: MoneyDraft };
    /** This line is covered by a package session already drawn at booking time
     *  (`pos_package_redemptions.id`); it rings up at 0 and is priced by the
     *  package, not by the cashier. */
    redemptionId?: string | null;
    /** This line is an instalment toward `pos_payment_plans.id`. */
    planId?: string | null;
    /** What the plan still owed when this instalment was added; the charge checks it. */
    planRemaining?: number;
  }

  /** Only a line with NO price set blocks checkout. A price of 0 is a valid
   *  value — a complimentary catalog item and a package-redeemed session both
   *  ring up at 0 and must be chargeable. */
  export function lineNeedsPrice(l: CartLine): boolean {
    return l.unitPrice == null;
  }

  /** Pure so it's usable both here and in the page for totals — integer cents,
   *  never float-accumulate. Throws on a draft the cart is already blocking. */
  export function lineCents(l: CartLine): number {
    const state = checkoutLineState(l);
    if (!state.ok) throw new CheckoutMoneyDraftError(state.code);
    return Number(state.value.totalMinor);
  }

  /** Same identity the `{#each}` keys on: two sessions of the SAME service (or
   *  a redeemed line plus a paid one) share a productId, and so does a booked
   *  session next to a walk-in sale of the same treatment — the booking id
   *  keeps those apart (a collision here is a hard `each_key_duplicate` crash
   *  that left /pos/sell blank after "Take payment in POS"). */
  export function lineKey(l: CartLine): string {
    return l.redemptionId ?? l.planId ?? (l.bookingId ? `b:${l.bookingId}` : l.sellable.productId);
  }

  /** One key per cart row. Two rows can share `lineKey`: the same product sold
   *  and gifted in one sale (meta spec 120 re-charges such a sale), or a
   *  visit's treatment and a product charged with it. A repeat gets `#n`, so
   *  the `{#each}` never sees a duplicate key. */
  export function lineKeys(lines: readonly CartLine[]): string[] {
    const seen = new Map<string, number>();
    return lines.map((l) => {
      const key = lineKey(l);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      return n ? `${key}#${n}` : key;
    });
  }
</script>

<script lang="ts">
  import { CalendarCheck, Minus, Percent, Plus, RefreshCw, Trash2, X } from 'lucide-svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import * as m from '$lib/paraglide/messages';
  import { Badge, Button, EmptyState, Picker, iconSizes } from '$lib/components/ui';
  import { canAct } from '$lib/access/can.svelte';
  import { formatDate, formatMoney } from '$lib/utils/format';
  import { appointmentChoicesFor, type CartAppointment } from './sell-appointments';
  import { decimalToNumber } from '$lib/money/decimal';
  import { serviceColumns } from '$lib/components/scheduling/service-picker-columns';
  import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
  import { sameCheckoutServiceBasis } from './booking-service-price';
  import { toastInfo } from '$lib/state/ui/toast.svelte';

  interface Props {
    lines: CartLine[];
    settings: { allowPriceOverride: boolean };
    /** Read-only rendering for the payment step's order summary: no steppers,
     *  no inputs, no remove — the cart is settled, not edited, at that point. */
    readOnly?: boolean;
    /** The client's uncharged appointments (spec 133): a service line may charge one. */
    appointments?: readonly CartAppointment[];
    serviceChoices?: readonly SellCartSellable[];
    allowBookingServiceChange?: boolean;
    /** Org timezone for the appointment times. */
    timeZone?: string;
  }

  let {
    lines = $bindable(),
    settings,
    readOnly = false,
    appointments = [],
    serviceChoices = [],
    allowBookingServiceChange = false,
    timeZone,
  }: Props = $props();

  // ── Spec 133: a service line charges the appointment the client already has.
  const when = (iso: string) =>
    formatDate(iso, {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    });
  function bookedLabel(l: CartLine): string {
    const a = appointments.find((x) => x.bookingId === l.bookingId);
    return a ? m.pos_sell_appt_on({ when: when(a.startTime) }) : m.pos_sell_appt_booked();
  }
  function canChangeBookedService(line: CartLine) {
    if (
      !allowBookingServiceChange ||
      !line.bookingId ||
      line.sellable.kind !== 'service' ||
      Number(line.qty) !== 1 ||
      line.planId ||
      line.redemptionId
    )
      return false;
    const a = appointments.find((choice) => choice.bookingId === line.bookingId);
    return (
      !!a &&
      isLiveBookingStatus(a.status) &&
      lines.filter((row) => row.bookingId === line.bookingId && row.sellable.kind === 'service')
        .length === 1
    );
  }
  /** Appointments linked in this cart: only those can be unlinked here (a handoff from the agenda stays). */
  const linkedHere = new SvelteSet<string>();
  let otherOpen = $state<number | null>(null);
  function setAppointment(index: number, bookingId: string | null) {
    lines = lines.map((line, i) => (i === index ? { ...line, bookingId } : line));
  }
  function linkAppointment(index: number, a: CartAppointment) {
    setAppointment(index, a.bookingId);
    linkedHere.add(a.bookingId);
    otherOpen = null;
  }
  function unlinkAppointment(index: number, bookingId: string) {
    linkedHere.delete(bookingId);
    setAppointment(index, null);
  }

  let servicePickerOpen = $state(false);
  let changingBooking = $state<string | null>(null);
  let serviceChangeRefused = $state(false);
  const switchOptions = $derived(
    serviceChoices
      .filter((row) => row.active && row.kind === 'service')
      .map((row) => ({ ...row, title: row.name })),
  );
  const switchColumns = serviceColumns<(typeof switchOptions)[number]>();
  const switchingLine = $derived(
    lines.find((line) => line.bookingId === changingBooking && line.sellable.kind === 'service'),
  );
  function openServicePicker(line: CartLine) {
    changingBooking = line.bookingId ?? null;
    serviceChangeRefused = false;
    servicePickerOpen = true;
  }
  function chooseService(option: SellCartSellable) {
    const old = switchingLine;
    if (!old || !old.bookingId) return;
    const basis = old.bookingServiceChange?.originalUnitPrice ?? old.sellable.unitPrice;
    if (!sameCheckoutServiceBasis(basis, option.unitPrice, old.unitPrice)) {
      serviceChangeRefused = true;
      return;
    }
    const fromProductId = old.bookingServiceChange?.fromProductId ?? old.sellable.productId;
    lines = lines.map((line) =>
      line !== old
        ? line
        : {
            ...line,
            sellable: option,
            bookingServiceChange:
              fromProductId !== option.productId && basis != null
                ? { fromProductId, originalUnitPrice: basis }
                : undefined,
          },
    );
  }

  // Discount is the rare field — it hides behind a per-line affordance so the
  // common line is one row of name+total and one row of qty+price.
  // TODO(handoff): the affordance is one-way — once opened, a line's discount
  // field stays visible for the rest of the session (typing 0 leaves the input
  // on screen). Fine at the till, but a "clear discount" verb is missing. See
  // meta proposals/2026-09-13-pos-packages-plans-s1-followups.md §29.
  const keys = $derived(lineKeys(lines));
  let discountOpen = $state<Record<string, boolean>>({});
  function showDiscount(l: CartLine): boolean {
    const state = checkoutLineState(l);
    return (
      (state.ok && state.value.discountMinor > 0n) || discountOpen[keys[lines.indexOf(l)]] === true
    );
  }

  function priceEditable(l: CartLine): boolean {
    // A redeemed session is priced by the package, not by the cashier.
    if (l.redemptionId || l.bookingServiceChange) return false;
    return l.sellable.unitPrice == null || (settings.allowPriceOverride && canAct('pos', 'manage'));
  }
  function setQty(l: CartLine, raw: string) {
    if (l.bookingServiceChange) return;
    l.qty = raw;
  }
  function stepQty(l: CartLine, delta: number) {
    if (l.bookingServiceChange) return;
    try {
      const current = decimalToNumber(l.qty);
      l.qty = String(Math.max(1, Math.round(current) + delta));
    } catch {
      // Keep the invalid draft visible for correction.
    }
  }
  function setPrice(l: CartLine, raw: string) {
    l.unitPrice = raw;
  }
  function setDiscount(l: CartLine, raw: string) {
    if (l.bookingServiceChange) return;
    l.discount = raw;
  }
  function issueMessage(code: string): string {
    if (code === 'invalid_qty') return m.pos_money_invalid_qty();
    if (code === 'invalid_discount') return m.pos_money_invalid_discount();
    if (code === 'missing_price') return m.pos_price_required();
    return m.pos_money_invalid_price();
  }
  function remove(i: number) {
    const line = lines[i];
    if (line?.bookingId && line.sellable.kind === 'service')
      toastInfo(m.sched_correction_checkout_pending({ appointment: bookedLabel(line) }));
    lines = lines.filter((_, idx) => idx !== i);
  }
</script>

<div class="cart">
  {#if lines.length === 0}
    <EmptyState title={m.pos_sell_cart_empty()} compact />
  {:else}
    <div class="lines">
      <!-- Key by the line's own identity: two sessions of the SAME service (or a
           redeemed line plus a paid one) share a productId and would collide. -->
      {#each lines as l, i (keys[i])}
        {@const money = checkoutLineState(l)}
        <div class="line" class:warn={!money.ok}>
          <div class="line-top">
            <span class="name">{l.sellable.name}</span>
            {#if l.redemptionId}
              <Badge variant="semantic" value="success" size="sm">{m.pos_pkg_line()}</Badge>
            {:else if l.planId}
              <Badge variant="semantic" value="info" size="sm">{m.pos_plan_line()}</Badge>
            {/if}
            <span class="line-total">{money.ok ? formatMoney(money.value.total) : '—'}</span>
            {#if !readOnly}
              {#if serviceChoices.length && canChangeBookedService(l)}
                <Button
                  variant="ghost"
                  size="xs"
                  shape="icon"
                  aria-label={m.sched_correction_checkout_change()}
                  onclick={() => openServicePicker(l)}
                >
                  <RefreshCw size={iconSizes.xs} aria-hidden="true" />
                </Button>
              {/if}
              <Button
                variant="ghost"
                size="xs"
                shape="icon"
                class="rm"
                title={m.common_remove()}
                onclick={() => remove(i)}><Trash2 size={iconSizes.xs} /></Button
              >
            {/if}
          </div>
          {#if l.bookingId}
            <div class="appt">
              <CalendarCheck size={iconSizes.xs} aria-hidden="true" />
              <span>{bookedLabel(l)}</span>
              {#if l.bookingServiceChange}<span>{m.sched_correction_checkout_on_charge()}</span
                >{/if}
              {#if !readOnly && !l.bookingServiceChange && linkedHere.has(l.bookingId)}
                <Button
                  variant="ghost"
                  size="xs"
                  shape="icon"
                  title={m.pos_sell_appt_unlink()}
                  aria-label={m.pos_sell_appt_unlink()}
                  onclick={() => unlinkAppointment(i, l.bookingId ?? '')}
                  ><X size={iconSizes.xs} /></Button
                >
              {/if}
            </div>
          {:else if !readOnly}
            {@const choices = appointmentChoicesFor(l, appointments, lines)}
            {#if choices.length}
              <div class="appt">
                <Button variant="outline" size="xs" onclick={() => linkAppointment(i, choices[0])}>
                  <CalendarCheck size={iconSizes.xs} aria-hidden="true" />
                  {m.pos_sell_appt_charge({ when: when(choices[0].startTime) })}
                </Button>
                {#if choices.length > 1}
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-expanded={otherOpen === i}
                    onclick={() => (otherOpen = otherOpen === i ? null : i)}
                    >{m.pos_sell_appt_other()}</Button
                  >
                {/if}
              </div>
              {#if otherOpen === i}
                <div class="appt">
                  {#each choices.slice(1) as a (a.bookingId)}
                    <Button variant="ghost" size="xs" onclick={() => linkAppointment(i, a)}
                      >{m.pos_sell_appt_on({ when: when(a.startTime) })}</Button
                    >
                  {/each}
                </div>
              {/if}
            {/if}
          {/if}
          {#if readOnly}
            <span class="ro-row"
              >{m.pos_pay_line_detail({
                qty: money.ok ? String(money.value.qty) : String(l.qty),
                price: money.ok ? formatMoney(money.value.unitPrice) : '—',
              })}{money.ok && money.value.discountMinor > 0n
                ? ` · −${formatMoney(money.value.discount)}`
                : ''}</span
            >
          {:else}
            <div class="line-row">
              <div class="stepper">
                <Button
                  variant="ghost"
                  size="xs"
                  shape="icon"
                  class="step"
                  disabled={!!l.bookingServiceChange}
                  title={m.pos_pay_qty_less()}
                  onclick={() => stepQty(l, -1)}><Minus size={iconSizes.xs} /></Button
                >
                <input
                  class="inp qty"
                  type="text"
                  inputmode="decimal"
                  aria-label={m.pos_sell_qty()}
                  aria-invalid={!money.ok && money.code === 'invalid_qty'}
                  value={l.qty}
                  disabled={!!l.bookingServiceChange}
                  oninput={(e) => setQty(l, (e.currentTarget as HTMLInputElement).value)}
                />
                <Button
                  variant="ghost"
                  size="xs"
                  shape="icon"
                  class="step"
                  disabled={!!l.bookingServiceChange}
                  title={m.pos_pay_qty_more()}
                  onclick={() => stepQty(l, 1)}><Plus size={iconSizes.xs} /></Button
                >
              </div>
              <input
                class="inp price"
                type="text"
                inputmode="decimal"
                aria-label={m.pos_sell_price()}
                aria-invalid={!money.ok &&
                  (money.code === 'invalid_amount' || money.code === 'missing_price')}
                title={m.pos_sell_price()}
                disabled={!priceEditable(l)}
                value={l.unitPrice ?? ''}
                oninput={(e) => setPrice(l, (e.currentTarget as HTMLInputElement).value)}
              />
              {#if showDiscount(l)}
                <input
                  class="inp price disc"
                  type="text"
                  inputmode="decimal"
                  aria-label={m.pos_sell_discount()}
                  aria-invalid={!money.ok && money.code === 'invalid_discount'}
                  title={m.pos_sell_discount()}
                  value={l.discount}
                  disabled={!!l.bookingServiceChange}
                  oninput={(e) => setDiscount(l, (e.currentTarget as HTMLInputElement).value)}
                />
              {:else}
                <Button
                  variant="ghost"
                  size="xs"
                  shape="icon"
                  class="disc-btn"
                  disabled={!!l.bookingServiceChange}
                  title={m.pos_sell_discount()}
                  aria-label={m.pos_sell_discount()}
                  onclick={() => (discountOpen[keys[i]] = true)}
                  ><Percent size={iconSizes.xs} /></Button
                >
              {/if}
            </div>
          {/if}
          {#if !money.ok}
            <span class="req" role="status">{issueMessage(money.code)}</span>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>

{#if !readOnly}
  <Picker
    bind:open={servicePickerOpen}
    title={m.sched_correction_checkout_change()}
    columns={switchColumns}
    rows={switchOptions}
    getRowId={(option) => option.productId}
    searchText={(option) => option.name}
    selectionMode="single"
    pickedIds={new Set(switchingLine ? [switchingLine.sellable.productId] : [])}
    onPick={chooseService}
    storageKey="pos-booked-service-change"
  />
  {#if serviceChangeRefused}
    <p role="alert" class="t-caption cart-price-refused">{m.sched_correction_checkout_price()}</p>
    <Button variant="outline" size="xs" href="/pos/history?review=service-correction">
      {m.sched_correction_review_sale()}
    </Button>
  {/if}
{/if}

<style>
  .cart-price-refused {
    color: var(--color-danger-fg);
  }
  .cart {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    min-height: 0;
  }
  .lines {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .line {
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    padding: var(--space-1) var(--space-2);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .line.warn {
    border-color: color-mix(in srgb, var(--color-danger-fg) 50%, transparent);
    background: color-mix(in srgb, var(--color-danger-fg) 6%, transparent);
  }
  .line-top {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .name {
    flex: 1;
    font-size: var(--font-size-body);
    font-weight: 500;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .line-total {
    font-size: var(--font-size-body);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .ro-row {
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .cart :global(.rm) {
    color: var(--color-text-tertiary);
    flex-shrink: 0;
  }
  .cart :global(.rm):hover {
    color: var(--color-danger-fg);
  }
  .line-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  /* qty stepper — one bordered group so − [n] + reads as a single control */
  .stepper {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-sm);
    background: var(--color-surface-2);
  }
  .cart :global(.step) {
    color: var(--color-text-secondary);
  }
  .stepper .inp {
    width: 2.4rem;
    border: none;
    background: transparent;
    text-align: center;
    padding: 0;
  }
  .inp {
    min-height: var(--control-height-xs);
    padding: var(--space-0-5) var(--space-2);
    font-size: var(--font-size-body);
    border-radius: var(--radius-sm);
    background: var(--color-surface-2);
    border: 1px solid var(--color-border-default);
    color: var(--color-text-primary);
    font-variant-numeric: tabular-nums;
  }
  .inp:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .price {
    flex: 1;
    min-width: 0;
    text-align: right;
  }
  .disc {
    max-width: 5rem;
    color: var(--color-danger-fg);
  }
  .cart :global(.disc-btn) {
    color: var(--color-text-tertiary);
    flex-shrink: 0;
  }
  .req {
    font-size: var(--font-size-caption);
    color: var(--color-danger-fg);
  }
  .appt {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
  }
</style>
