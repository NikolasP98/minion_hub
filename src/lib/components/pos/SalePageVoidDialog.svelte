<script lang="ts">
  /**
   * "Anular venta" on the page of a sale: what happens with the money, a required
   * reason. What the page already knows would be refused is said first, instead of a
   * form that cannot succeed. The server decides again (`services/pos/sale-void.ts`).
   */
  import { untrack } from 'svelte';
  import { Button, Textarea } from '@minion-stack/ui';
  import { Dialog } from '$lib/components/ui/foundations';
  import { AUTHORITY_DIALOG_CLASS } from '$lib/components/layout/floating-assistant-modal';
  import { canViewPath } from '$lib/access/can.svelte';
  import { bookingHref } from '$lib/components/scheduling/kit/booking-href';
  import { salePageRefusal, VOID_REASON_MAX, type SalePageRefusal } from '$lib/pos/void-window';
  import { formatDate, formatMoney } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';
  import VoidMoneyChoice from './VoidMoneyChoice.svelte';
  import { emptyAnswer, voidBody, type SaleFacts } from './void-sale';

  interface Props {
    ticketId: string;
    humanId: string | null;
    submittedAt: Date | string;
    stockEntryId: string | null;
    sale: SaleFacts;
    periodLocked: boolean;
    reconciled: boolean;
    hasPlan: boolean;
    testDocument: boolean;
    saleVoid: {
      windowDays: number;
      lastDay: string;
      tooOld: boolean;
      inFuture: boolean;
      taxDocument: 'accepted' | 'pending' | null;
      creditUsed: number;
      appointments: { id: string; status: string; start: Date | string }[];
    };
    /** The sale changed on the server: reload it. */
    onchanged: () => Promise<unknown>;
    /** What receives focus once the sale is void and the button that opened this is gone. */
    fallbackFocus: string;
  }
  let {
    ticketId,
    humanId,
    submittedAt,
    stockEntryId,
    sale,
    periodLocked,
    reconciled,
    hasPlan,
    testDocument,
    saleVoid,
    onchanged,
    fallbackFocus,
  }: Props = $props();

  let open = $state(false);
  let answer = $state(emptyAnswer());
  let reason = $state('');
  let busy = $state(false);
  let error = $state<string | null>(null);
  /** The void is settled; only this message is left to read. */
  let settled = $state<string | null>(null);
  let stockLeft = $state(false);
  let dialog = $state<Dialog>();

  /** The page makes one dialog per sale (`{#key}`), so another sale never finds this one's answers. */
  export function show(opener: HTMLElement) {
    answer = emptyAnswer();
    reason = '';
    error = settled = null;
    stockLeft = false;
    // Safari does not focus a clicked button, and the dialog gives the focus back to what had it.
    opener.focus();
    open = true;
  }

  // The choice belongs to the payments it was made for, whatever refreshed them. The reason stays.
  const revision = $derived(sale.paymentsRevision);
  $effect.pre(() => {
    void revision;
    untrack(() => {
      if (answer.outcome) error ??= m.pos_sale_void_err_payments();
      answer = emptyAnswer();
    });
  });

  /** A calendar day, not an instant: shown as written, whatever the browser's time zone. */
  const day = (key: string) =>
    formatDate(`${key}T12:00:00Z`, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  /** Credit alone returns by itself: there is nothing to ask, and nothing to hand back. */
  const asksMoney = $derived(sale.money.length > 0);
  const body = $derived(
    voidBody(sale, asksMoney ? answer : { ...emptyAnswer(), outcome: 'kept' }, reason),
  );

  const refusal = $derived(salePageRefusal({ periodLocked, reconciled, ...saleVoid }));
  const BLOCKED: Record<SalePageRefusal, () => string> = {
    period_locked: m.pos_swap_err_period,
    reconciled: m.pos_swap_err_reconciled,
    emitted: m.pos_sale_void_err_document,
    emission_pending: m.pos_sale_void_err_pending,
    void_future_sale: () =>
      m.pos_sale_void_err_future({
        date: formatDate(submittedAt, { dateStyle: 'long', timeStyle: 'short' }),
      }),
    void_too_old: () =>
      m.pos_sale_void_err_too_old({ date: day(saleVoid.lastDay), days: saleVoid.windowDays }),
  };
  const blocked = $derived(refusal && BLOCKED[refusal]());
  const ready = $derived(!busy && reason.trim() !== '' && body !== null);

  const REFUSED: Record<string, () => string> = {
    ...BLOCKED,
    // The day changed, or the setting did, while the dialog was open.
    void_too_old: m.pos_sale_void_err_too_old_now,
    payments_changed: m.pos_sale_void_err_payments,
    no_open_shift: m.pos_sale_void_err_no_shift,
    no_party: m.pos_void_credit_no_client,
    package_in_use: m.pos_rering_err_package,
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
        body: JSON.stringify({ ...body, purpose: 'page' }),
      });
      if (!res.ok) {
        const { code } = (await res.json().catch(() => ({}))) as { code?: string };
        if (code === 'already_void') {
          settled = m.pos_sale_void_err_already();
          await onchanged();
        } else if (code && REFUSED[code]) {
          error = REFUSED[code]();
          if (code === 'payments_changed') answer = emptyAnswer(); // also when the refresh below fails
          await onchanged();
        } else if (res.status === 503) error = m.busy_try_again();
        else if (res.status === 403) error = m.pos_appt_cancel_paid_forbidden();
        else {
          error = m.pos_sale_void_err_unknown();
          await onchanged();
        }
        return;
      }
      const { ticket } = (await res.json().catch(() => ({}))) as {
        ticket?: { stockWarning?: { code?: string } | null };
      };
      stockLeft = ticket?.stockWarning?.code === 'void_stock_failed';
      if (stockLeft) settled = m.pos_sale_void_err_stock();
      // Reload first: the button that opened this is then gone, and focus goes to `fallbackFocus`.
      await onchanged();
      if (!stockLeft) open = false;
    } catch {
      // No answer: the sale may be void. Show it as it is before anyone tries again.
      error = m.pos_sale_void_err_unknown();
      await onchanged();
    } finally {
      busy = false;
    }
  }
</script>

<Dialog
  bind:this={dialog}
  bind:open
  title={m.pos_sale_void_title({ sale: humanId ?? '' })}
  size="sm"
  dismissible={!busy}
  hideClose={busy}
  initialFocus=".void-form input, .void-form textarea"
  {fallbackFocus}
  class={AUTHORITY_DIALOG_CLASS}
  dirty={!settled && !blocked && (reason !== '' || answer.outcome !== null)}
>
  <div class="void-form form t-body">
    {#if settled}
      <p role={stockLeft ? 'alert' : 'status'}>{settled}</p>
      {#if stockLeft}
        <a class="link" href={stockEntryId ? `/stock/entries/${stockEntryId}` : '/stock/entries'}
          >{m.pos_ticket_stock_link()}</a
        >
      {/if}
    {:else if blocked}
      <p role="alert">{blocked}</p>
      {#if refusal === 'void_too_old' && canViewPath('/pos/settings')}
        <a class="link" href="/pos/settings">{m.pos_sale_void_open_settings()}</a>
      {/if}
    {:else}
      <p>{m.pos_sale_void_intro()}</p>

      {#if asksMoney}
        <VoidMoneyChoice {sale} bind:answer />
      {:else if saleVoid.creditUsed > 0}
        <p>
          {m.pos_sale_void_credit_back({
            amount: formatMoney(saleVoid.creditUsed, sale.currency),
          })}
        </p>
      {:else}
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
        </div>
      {/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
    {/if}
  </div>
  {#snippet footer()}
    <Button
      type="button"
      variant="outline"
      disabled={busy}
      onclick={() => dialog?.requestClose('close-button')}>{m.common_close()}</Button
    >
    {#if !settled && !blocked}
      <Button type="button" variant="danger" loading={busy} disabled={!ready} onclick={confirm}
        >{m.pos_sale_void_action()}</Button
      >
    {/if}
  {/snippet}
</Dialog>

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
