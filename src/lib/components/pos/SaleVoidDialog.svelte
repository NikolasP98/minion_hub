<script lang="ts" module>
  /** The voided sale as `POST /api/pos/tickets/:id/void` returns it. */
  export interface VoidedSale {
    id: string;
    stockWarning?: unknown;
  }
</script>

<script lang="ts">
  /**
   * The ONE dialog that voids sales (till, agenda, sale page). It loads each
   * sale, asks what happened to its money in plain words, and voids it. A
   * refused or failed void keeps the dialog open and says why.
   */
  import { untrack, type Snippet } from 'svelte';
  import * as m from '$lib/paraglide/messages';
  import { Input, Spinner } from '$lib/components/ui';
  import { ConfirmDialog } from '$lib/components/ui/foundations';
  import { VOID_REASON_MAX, type VoidPurpose } from '$lib/pos/void-window';
  import VoidMoneyChoice from './VoidMoneyChoice.svelte';
  import {
    emptyAnswer,
    saleFacts,
    voidBody,
    type MoneyAnswer,
    type SaleFacts,
    type TicketDetail,
  } from './void-sale';

  let {
    open = $bindable(false),
    tickets,
    purpose,
    bookingId,
    preserveMissedVisit = false,
    title = m.pos_void_title(),
    message = m.pos_void_message(),
    confirmLabel = m.pos_void_action(),
    details,
    onvoided,
    onclose,
  }: {
    open?: boolean;
    tickets: { id: string }[];
    /** What this screen voids for. The server checks it against the sale. */
    purpose: Exclude<VoidPurpose, 'page'>;
    /** With `appointment`: the selected visit, if there is one. */
    bookingId?: string | null;
    preserveMissedVisit?: boolean;
    title?: string;
    message?: string;
    confirmLabel?: string;
    details?: Snippet;
    /** Every sale is void. Empty when they all already were. */
    onvoided: (sales: VoidedSale[]) => void | Promise<void>;
    onclose?: () => void;
  } = $props();

  let sales = $state<SaleFacts[] | null>(null);
  let answers = $state<Record<string, MoneyAnswer>>({});
  let reason = $state('');
  let failure = $state('');
  let voided: VoidedSale[] = [];
  let run = 0;

  const pending = $derived((sales ?? []).filter((s) => !s.void));
  /** No choice helps here: said at once, and nothing of the group is voided. */
  const blocked = $derived(
    pending.some((s) => s.taxDocument === 'accepted')
      ? m.pos_sale_void_err_document()
      : pending.some((s) => s.taxDocument)
        ? m.pos_sale_void_err_pending()
        : '',
  );
  const asksReason = $derived(pending.some((s) => answers[s.id]?.outcome === 'never_arrived'));

  $effect(() => {
    if (!open) return;
    untrack(() => {
      sales = null;
      answers = {};
      reason = '';
      voided = [];
      void load().catch(() => {});
    });
  });

  async function load() {
    const mine = ++run;
    const loaded = await Promise.all(
      tickets.map(async (t) => {
        const res = await fetch(`/api/pos/tickets/${t.id}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return saleFacts((await res.json()) as TicketDetail);
      }),
    );
    if (mine !== run) return; // opened again for another sale meanwhile
    for (const sale of loaded) answers[sale.id] ??= emptyAnswer();
    sales = loaded;
  }

  const REFUSAL: Record<string, () => string> = {
    no_open_shift: m.pos_appt_cancel_paid_no_shift,
    period_locked: m.pos_swap_err_period,
    reconciled: m.pos_swap_err_reconciled,
    no_party: m.pos_void_credit_no_client,
    package_in_use: m.pos_rering_err_package,
    already_void: m.pos_void_err_already,
    emitted: m.pos_sale_void_err_document,
    emission_pending: m.pos_sale_void_err_pending,
    payments_changed: m.pos_sale_void_err_payments,
    void_too_old: m.pos_sale_void_err_too_old_now,
    void_missed_visit_changed: m.pos_appt_void_missed_changed,
    stock_busy: m.busy_try_again,
  };

  function fail(text: string): never {
    failure = text;
    throw new Error(text);
  }

  async function confirm() {
    if (!sales) await load().catch(() => fail(m.pos_void_err_load()));
    const requests = pending.map((sale) => ({
      sale,
      body:
        voidBody(
          sale,
          answers[sale.id],
          answers[sale.id].outcome === 'never_arrived' ? reason : '',
        ) ?? fail(m.pos_void_err_choose()),
    }));
    for (const { sale, body } of requests) {
      const res = await fetch(`/api/pos/tickets/${sale.id}/void`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...body,
          purpose,
          ...(bookingId ? { bookingId } : {}),
          ...(preserveMissedVisit ? { preserveMissedVisit: true } : {}),
        }),
      }).catch(() => fail(m.pos_void_err_generic()));
      const answer = (await res.json().catch(() => ({}))) as {
        code?: string;
        ticket?: VoidedSale;
      };
      if (!res.ok) {
        // Voided elsewhere (or by a request whose answer was lost): show it as it is now.
        if (answer.code === 'already_void') await load().catch(() => {});
        // The choice was made for other payments: ask again about the ones of now.
        if (answer.code === 'payments_changed') {
          answers[sale.id] = emptyAnswer();
          await load().catch(() => {});
        }
        fail(
          res.status === 403
            ? m.pos_appt_cancel_paid_forbidden()
            : (REFUSAL[answer.code ?? '']?.() ?? m.pos_void_err_generic()),
        );
      }
      sale.void = true;
      voided.push(answer.ticket ?? { id: sale.id });
    }
    await Promise.resolve(onvoided(voided)).catch(() => fail(m.pos_void_err_after()));
  }
</script>

<ConfirmDialog
  bind:open
  tone="danger"
  title={preserveMissedVisit ? m.pos_void_title() : title}
  message={preserveMissedVisit ? m.pos_appt_void_missed_message() : message}
  confirmLabel={preserveMissedVisit ? m.pos_void_action() : confirmLabel}
  failureMessage={blocked || failure}
  retryable={!blocked}
  onconfirm={confirm}
  onclose={() => onclose?.()}
>
  {#snippet details()}
    {@render details?.()}
    {#if !sales}
      <Spinner size="sm" />
    {/if}
    {#each pending as sale (sale.id)}
      {#if tickets.length > 1}
        <p class="t-label sale">#{sale.humanId ?? sale.id.slice(0, 8)}</p>
      {/if}
      {#if sale.payments.length && !blocked}
        <VoidMoneyChoice {sale} bind:answer={answers[sale.id]} />
      {/if}
    {/each}
    {#if asksReason}
      <div class="reason">
        <Input label={m.pos_void_reason()} bind:value={reason} maxlength={VOID_REASON_MAX} />
      </div>
    {/if}
  {/snippet}
</ConfirmDialog>

<style>
  .sale {
    margin: var(--space-3) 0 0;
  }
  .reason {
    margin-top: var(--space-3);
  }
</style>
