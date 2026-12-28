<script lang="ts">
  /**
   * "Anular venta" on the page of a sale: what happens with the money, a required
   * reason, and optionally the linked appointments. What the page already knows
   * would be refused is said first, instead of a form that cannot succeed. The
   * server decides again (`services/pos/sale-void.ts`).
   */
  import { Button, Checkbox, Radio, Textarea } from '@minion-stack/ui';
  import { Modal } from '$lib/components/ui';
  import { canAct, canViewPath } from '$lib/access/can.svelte';
  import { bookingHref } from '$lib/components/scheduling/kit/booking-href';
  import { VOID_REASON_MAX } from '$lib/pos/void-window';
  import { formatDate, formatMoney } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';

  type Refund = 'cash' | 'credit' | 'none';
  interface Props {
    open: boolean;
    ticketId: string;
    humanId: string | null;
    currency: string;
    customerName: string | null;
    hasParty: boolean;
    periodLocked: boolean;
    reconciled: boolean;
    hasPlan: boolean;
    testDocument: boolean;
    saleVoid: {
      windowDays: number;
      lastDay: string;
      tooOld: boolean;
      taxDocument: string | null;
      money: { method: string; label: string; amount: number; drawer: boolean }[];
      creditUsed: number;
      creditMismatch: boolean;
      appointments: { id: string; status: string; start: Date | string }[];
    };
    /** The sale changed on the server: reload it. */
    onchanged: () => Promise<void> | void;
  }
  let {
    open = $bindable(),
    ticketId,
    humanId,
    currency,
    customerName,
    hasParty,
    periodLocked,
    reconciled,
    hasPlan,
    testDocument,
    saleVoid,
    onchanged,
  }: Props = $props();

  let refund = $state('');
  let reason = $state('');
  let cancelAppointments = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  /** The void is settled; only this message is left to read. */
  let settled = $state<string | null>(null);

  let wasOpen = false;
  $effect(() => {
    if (open && !wasOpen) {
      refund = '';
      reason = '';
      cancelAppointments = false;
      error = settled = null;
    }
    wasOpen = open;
  });

  const money = (amount: number) => formatMoney(amount, currency);
  /** A calendar day, not an instant: shown as written, whatever the browser's time zone. */
  const day = (key: string) =>
    formatDate(`${key}T12:00:00Z`, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const outside = $derived(saleVoid.money.reduce((sum, line) => sum + line.amount, 0));
  const drawer = $derived(saleVoid.money.filter((line) => line.drawer));
  const elsewhere = $derived(saleVoid.money.filter((line) => !line.drawer));
  const list = (lines: typeof saleVoid.money) =>
    lines.map((line) => `${line.label} ${money(line.amount)}`).join(', ');
  const asksRefund = $derived(outside > 0);
  // TODO(handoff): store credit plus other money cannot go back as store credit until minion_hub
  // PR 1659 is on master (`assertSalePageVoidInTx`). See minion-meta
  // proposals/2026-12-27-hub-void-from-sale-page-open-ends.md.
  const creditOption = $derived(hasParty && saleVoid.creditUsed === 0 && !saleVoid.creditMismatch);

  const live = $derived(
    saleVoid.appointments.filter((a) => a.status === 'pending' || a.status === 'accepted'),
  );
  const canCancelAppointments = $derived(live.length > 0 && canAct('pos', 'edit'));

  const blocked = $derived(
    periodLocked
      ? m.pos_swap_err_period()
      : reconciled
        ? m.pos_swap_err_reconciled()
        : saleVoid.taxDocument
          ? m.pos_sale_void_err_document()
          : saleVoid.tooOld
            ? m.pos_sale_void_err_too_old({
                date: day(saleVoid.lastDay),
                days: saleVoid.windowDays,
              })
            : null,
  );
  const ready = $derived(!busy && reason.trim() !== '' && (!asksRefund || refund !== ''));

  const REFUSED: Record<string, () => string> = {
    no_open_shift: m.pos_sale_void_err_no_shift,
    period_locked: m.pos_swap_err_period,
    reconciled: m.pos_swap_err_reconciled,
    no_party: m.pos_rering_err_no_party,
    package_in_use: m.pos_rering_err_package,
    emitted: m.pos_sale_void_err_document,
    credit_mismatch: m.pos_sale_void_credit_mismatch,
    credit_returns: m.pos_sale_void_credit_only_once,
    void_reason_required: m.pos_sale_void_err_reason,
    void_reason_too_long: m.pos_sale_void_err_reason,
  };

  async function confirm() {
    if (!ready) return;
    busy = true;
    error = null;
    try {
      const res = await fetch(`/api/pos/tickets/${ticketId}/void`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          salePage: true,
          reason: reason.trim(),
          // Nothing came in from outside: there is nothing to ask, and nothing to hand back.
          refund: (asksRefund ? refund : 'none') as Refund,
        }),
      });
      if (!res.ok) {
        const { code } = (await res.json().catch(() => ({}))) as { code?: string };
        if (code === 'already_void') {
          settled = m.pos_sale_void_err_already();
          await onchanged();
        } else if (code === 'void_too_old') {
          // The day changed, or the setting did, while the dialog was open.
          error = m.pos_sale_void_err_too_old_now();
          await onchanged();
        } else if (code && REFUSED[code]) error = REFUSED[code]();
        else if (res.status === 503) error = m.busy_try_again();
        else if (res.status === 403) error = m.pos_appt_cancel_paid_forbidden();
        else {
          error = m.pos_sale_void_err_unknown();
          await onchanged();
        }
        return;
      }
      let failed = 0;
      if (cancelAppointments && canCancelAppointments)
        for (const appointment of live) {
          const cancelled = await fetch(`/api/pos/appointments/${appointment.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'cancelled' }),
          }).catch(() => null);
          if (!cancelled?.ok) failed++;
        }
      if (failed) settled = m.pos_sale_void_appointment_failed();
      else open = false;
      await onchanged();
    } catch {
      // No answer: the sale may be void. Show it as it is before anyone tries again.
      error = m.pos_sale_void_err_unknown();
      await onchanged();
    } finally {
      busy = false;
    }
  }
</script>

<Modal
  bind:open
  title={m.pos_sale_void_title({ sale: humanId ?? '' })}
  size="sm"
  dismissible={!busy}
  dirty={!settled && !blocked && (reason !== '' || refund !== '' || cancelAppointments)}
>
  <div class="form t-body">
    {#if settled}
      <p role="status">{settled}</p>
    {:else if blocked}
      <p role="alert">{blocked}</p>
      {#if saleVoid.tooOld && !periodLocked && !reconciled && !saleVoid.taxDocument && canViewPath('/pos/settings')}
        <a class="link" href="/pos/settings">{m.pos_sale_void_open_settings()}</a>
      {/if}
    {:else}
      <p>{m.pos_sale_void_intro()}</p>

      {#if saleVoid.creditUsed > 0}
        <p>{m.pos_sale_void_credit_back({ amount: money(saleVoid.creditUsed) })}</p>
      {/if}
      {#if asksRefund}
        <fieldset class="group">
          <legend class="t-label">{m.pos_sale_void_money({ amount: money(outside) })}</legend>
          {#if !saleVoid.creditMismatch}
            <Radio
              name="sale-void-refund"
              value="cash"
              bind:group={refund}
              label={m.pos_sale_void_refund_now()}
              helper={[
                drawer.length ? m.pos_sale_void_refund_drawer({ list: list(drawer) }) : '',
                elsewhere.length ? m.pos_sale_void_refund_elsewhere({ list: list(elsewhere) }) : '',
                m.pos_sale_void_refund_shift(),
              ]
                .filter(Boolean)
                .join(' ')}
            />
          {/if}
          {#if creditOption}
            <Radio
              name="sale-void-refund"
              value="credit"
              bind:group={refund}
              label={m.pos_sale_void_refund_credit()}
              helper={m.pos_sale_void_refund_credit_hint({
                amount: money(outside),
                client: customerName ?? m.pos_ticket_customer(),
              })}
            />
          {/if}
          <Radio
            name="sale-void-refund"
            value="none"
            bind:group={refund}
            label={m.pos_sale_void_refund_none()}
            helper={m.pos_sale_void_refund_none_hint()}
          />
          {#if saleVoid.creditMismatch}
            <p class="hint t-caption">{m.pos_sale_void_credit_mismatch()}</p>
          {:else if saleVoid.creditUsed > 0}
            <p class="hint t-caption">{m.pos_sale_void_credit_only_once()}</p>
          {:else if !hasParty}
            <p class="hint t-caption">{m.pos_sale_void_no_client()}</p>
          {/if}
        </fieldset>
      {:else if saleVoid.creditMismatch}
        <p>{m.pos_sale_void_credit_mismatch()}</p>
      {:else if saleVoid.creditUsed === 0}
        <p>{m.pos_sale_void_no_money()}</p>
      {/if}

      {#if hasPlan}<p>{m.pos_sale_void_plan()}</p>{/if}
      {#if testDocument}<p class="hint t-caption">{m.pos_sale_void_test_document()}</p>{/if}

      <Textarea
        label={m.pos_tender_reason()}
        bind:value={reason}
        required
        rows={2}
        size="sm"
        maxlength={VOID_REASON_MAX}
        placeholder={m.pos_sale_void_reason_ph()}
        helper={m.pos_sale_void_reason_hint()}
      />

      {#if saleVoid.appointments.length}
        <div class="group">
          <p>{m.pos_sale_void_appointment()}</p>
          <ul>
            {#each saleVoid.appointments as appointment (appointment.id)}
              {@const href = bookingHref(appointment.id)}
              {@const when = formatDate(appointment.start, {
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              })}
              <li>
                {#if href}<a class="link" {href}>{when}</a>{:else}{when}{/if}
              </li>
            {/each}
          </ul>
          {#if canCancelAppointments}
            <Checkbox
              bind:checked={cancelAppointments}
              label={m.pos_sale_void_appointment_cancel()}
            />
          {/if}
        </div>
      {/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
    {/if}
  </div>
  {#snippet footer()}
    <Button type="button" variant="outline" disabled={busy} onclick={() => (open = false)}
      >{m.common_close()}</Button
    >
    {#if !settled && !blocked}
      <Button type="button" variant="danger" loading={busy} disabled={!ready} onclick={confirm}
        >{m.pos_sale_void_action()}</Button
      >
    {/if}
  {/snippet}
</Modal>

<style>
  .form,
  .group {
    display: flex;
    flex-direction: column;
  }
  .form {
    gap: var(--space-4);
  }
  .group {
    gap: var(--space-2);
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  legend {
    margin-bottom: var(--space-2);
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .hint {
    color: var(--color-text-secondary);
  }
  .link {
    color: var(--color-link);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .error {
    color: var(--color-danger-fg);
  }
</style>
