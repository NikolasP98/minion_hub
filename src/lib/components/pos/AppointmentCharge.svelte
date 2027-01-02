<script lang="ts" module>
  export interface AppointmentChargeLine {
    kind: 'service' | 'product';
    productId: string | null;
    bookingId: string;
    title: string;
    qty: number;
    unitPrice: number;
  }

  /** The id each appointment's sale was last sent with. Outlives the component: when an answer is
   *  lost and the step is closed and opened again, the retry must repeat that sale, not add one. */
  const attempts = new Map<string, TicketAttempt>();
</script>

<script lang="ts">
  /**
   * Charges what one appointment owes, at list price, without leaving the page. The sale goes
   * through the till's own endpoint, payment policy and duplicate-safe id; discounts, credit,
   * instalments and missing prices stay in the till (`ontill`).
   */
  import { page } from '$app/state';
  import { invalidate } from '$lib/navigation';
  import { Button } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { toastError, toastWarning } from '$lib/state/ui/toast.svelte';
  import { formatMoney } from '$lib/utils/format';
  import type { PosSettingsRead } from '$server/services/pos.service';
  import PaymentPanel, { type PaymentRow } from './PaymentPanel.svelte';
  import { cartMoneyState, paymentRowsState } from './checkout-money';
  import { cashierPaymentMethods } from './payment-policy';
  import {
    createPaymentPolicyRecovery,
    runPaymentPolicyTicketAttempt,
  } from './payment-policy-recovery.svelte';
  import {
    PosTicketRejected,
    submitPosTicket,
    ticketAttemptFor,
    type PosTicketRequest,
    type PosTicketResult,
    type TicketAttempt,
  } from './pos-ticket-transport';
  import ReservationWarning from './ReservationWarning.svelte';
  import { getShiftDialogs } from './shift-dialogs-context';
  import { saleStockText, shortfallItems } from './stock-shortage';
  import { ticketFailureMessage } from './ticket-failure';

  interface Props {
    lines: AppointmentChargeLine[];
    partyId: string | null;
    customerName: string | null;
    currency: string;
    posSettings: PosSettingsRead;
    timeZone?: string;
    /** The sale is recorded, or (null) its answer was lost or someone else charged it first: the
     *  host re-reads the appointment, which shows it paid if a sale did go through. */
    oncharged: (result: PosTicketResult | null) => void | Promise<void>;
    /** Hand the same lines to the till. */
    ontill: () => void;
  }
  let { lines, partyId, customerName, currency, posSettings, timeZone, oncharged, ontill }: Props =
    $props();

  let payments = $state<PaymentRow[]>([]);
  let failure = $state<string | null>(null);

  const recovery = createPaymentPolicyRecovery({
    owner: () => ({ actorId: page.data.user.id, orgId: page.data.activeOrgId ?? '' }),
    revision: () => posSettings.paymentPolicyRevision,
    reload: () => invalidate('pos:shift'),
  });
  let reservationWarning = $state<ReturnType<typeof ReservationWarning>>();
  let checkingReservation = $state(false);
  const dialogs = getShiftDialogs();
  /** Credit needs the client's balance, which only the till shows. */
  const methods = $derived(
    cashierPaymentMethods(posSettings.methods).filter(
      (x) => x.drawsOnCredit === false && !x.requiresCreditDecision,
    ),
  );
  const cart = $derived(
    cartMoneyState(lines.map((l) => ({ qty: l.qty, unitPrice: l.unitPrice, discount: 0 }))),
  );
  const paid = $derived(paymentRowsState(payments));
  const total = $derived(cart.ok ? cart.value.total : 0);
  const shiftOpen = $derived(!!page.data.openShift || posSettings.shiftMode === 'auto');
  const settled = $derived(
    cart.ok && paid.ok && total > 0 && paid.value.paidMinor === cart.value.totalMinor,
  );

  function refusalText(error: PosTicketRejected): string {
    if (error.code === 'pos_settings_changed') return m.journey_charge_changed();
    if (error.code === 'insufficient_stock' && error.items.length)
      return m.pos_stock_shortfall({ items: shortfallItems(error.items) });
    return ticketFailureMessage(error.code) ?? error.message;
  }

  async function charge() {
    if (!settled || recovery.submitting || checkingReservation) return;
    failure = null;
    const key = lines[0].bookingId;
    checkingReservation = true;
    const goOn = await reservationWarning?.passes({
      partyId,
      lines: lines.flatMap(({ kind, productId }) =>
        productId ? [{ sellable: { kind, productId } }] : [],
      ),
      exceptTicketId: attempts.get(key)?.id,
    });
    checkingReservation = false;
    // The lines may have changed meanwhile, so the charge is judged again.
    if (goOn === false || lines[0]?.bookingId !== key || !settled || !cart.ok || !paid.ok) return;
    const checked = { cart: cart.value, paid: paid.value };
    const paymentPolicyRevision = posSettings.paymentPolicyRevision;
    const request: PosTicketRequest = {
      lines: lines.map((l, i) => ({
        kind: l.kind,
        finProductId: l.productId,
        bookingId: l.bookingId,
        description: l.title,
        qty: checked.cart.lines[i].qty,
        unitPrice: checked.cart.lines[i].unitPrice,
        discount: 0,
        planId: null,
        redemptionId: null,
      })),
      payments: payments.map((p, i) => ({
        method: p.method,
        amount: checked.paid.rows[i].amount,
        tendered: p.takesTendered ? checked.paid.rows[i].tendered : null,
      })),
      partyId,
      customerName,
      allowNegativeStock: false,
    };
    const intent = ticketAttemptFor(attempts.get(key) ?? null, request);
    attempts.set(key, intent);
    const ticketId = intent.id;
    const orgId = page.data.activeOrgId;
    const attempt = await runPaymentPolicyTicketAttempt({
      recovery,
      paymentPolicyRevision,
      submit: () => submitPosTicket({ paymentPolicyRevision, request: { ...request, ticketId } }),
    });
    if (attempt.status === 'committed' || attempt.status === 'committed-stale') {
      attempts.delete(key);
      const { ticket, stockWarning } = attempt.value;
      if (stockWarning)
        toastWarning(
          m.pos_sell_success({ humanId: ticket.humanId ?? '—' }),
          saleStockText(stockWarning),
        );
      await oncharged(attempt.value);
    } else if (attempt.status === 'policy-changed') {
      payments = [];
      failure = m.journey_charge_changed();
    } else if (page.data.activeOrgId === orgId) {
      const { error } = attempt;
      if (error instanceof PosTicketRejected && error.code === 'booking_already_charged') {
        // Someone else charged it meanwhile: the re-read shows that sale's receipt here.
        const sale = error.message.match(/POS-[\w.-]+/)?.[0] ?? '';
        toastError(m.pos_sell_appt_charged({ sale }));
        await oncharged(null);
        return;
      }
      const refused = error instanceof PosTicketRejected;
      // The server refuses a second charge for a service, not for products alone (minion-meta issue 2101).
      const unknown = request.lines.some((l) => l.kind === 'service')
        ? m.journey_charge_unknown
        : m.journey_charge_unknown_products;
      const reason = refused ? refusalText(error) : unknown();
      // Staff moved on to another client: this card is gone, so the reason names whose charge it was.
      if (attempt.status === 'rejected-stale')
        toastError(
          m.journey_charge_check({ client: request.customerName ?? m.journey_unnamed() }),
          reason,
        );
      else failure = reason;
      if (!refused) await oncharged(null);
    }
  }
</script>

<ReservationWarning bind:this={reservationWarning} {timeZone} />

<div class="charge" data-component="appointment-charge">
  <ul class="lines">
    {#each lines as line (`${line.kind}:${line.bookingId}:${line.productId}`)}
      <li>
        <span class="name">{line.title}{line.qty === 1 ? '' : ` × ${line.qty}`}</span>
        <span class="num">{formatMoney(line.unitPrice * line.qty, currency)}</span>
      </li>
    {/each}
    <li class="total">
      <span>{m.journey_total()}</span>
      <span class="num">{formatMoney(total, currency)}</span>
    </li>
  </ul>

  {#if !shiftOpen}
    <p class="t-caption" role="status">{m.pos_no_open_shift()}</p>
    {#if dialogs}
      <Button size="sm" variant="outline" onclick={() => dialogs.startOpen()}
        >{m.pos_shift_open_cta()}</Button
      >
    {/if}
  {:else}
    <PaymentPanel {total} {methods} bind:payments />
    {#if failure}<p class="t-caption bad" role="alert">{failure}</p>{/if}
    <div class="acts">
      <Button
        disabled={!settled || recovery.blocksFinish}
        loading={recovery.submitting}
        onclick={charge}>{m.journey_charge_action({ amount: formatMoney(total, currency) })}</Button
      >
      <Button variant="ghost" disabled={recovery.submitting} onclick={ontill}
        >{m.journey_open_till()}</Button
      >
    </div>
  {/if}
</div>

<style>
  .charge {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .lines {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--font-size-body);
  }
  .lines li {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .num {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .total {
    padding-top: var(--space-2);
    border-top: 1px solid var(--color-border);
    font-weight: 600;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .bad {
    color: var(--color-danger-fg);
  }
</style>
