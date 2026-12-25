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
    title = m.pos_void_title(),
    message = m.pos_void_message(),
    confirmLabel = m.pos_void_action(),
    details,
    onvoided,
    onclose,
  }: {
    open?: boolean;
    tickets: { id: string }[];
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
  };

  function fail(text: string): never {
    failure = text;
    throw new Error(text);
  }

  async function confirm() {
    if (!sales) await load().catch(() => fail(m.pos_void_err_load()));
    const requests = pending.map((sale) => ({
      sale,
      body: voidBody(sale, answers[sale.id], reason) ?? fail(m.pos_void_err_choose()),
    }));
    for (const { sale, body } of requests) {
      const res = await fetch(`/api/pos/tickets/${sale.id}/void`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(() => fail(m.pos_void_err_generic()));
      const answer = (await res.json().catch(() => ({}))) as {
        code?: string;
        ticket?: VoidedSale;
      };
      if (!res.ok) {
        // Voided elsewhere (or by a request whose answer was lost): show it as it is now.
        if (answer.code === 'already_void') await load().catch(() => {});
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
  {title}
  {message}
  {confirmLabel}
  failureMessage={failure}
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
      {#if sale.payments.length}
        <VoidMoneyChoice {sale} bind:answer={answers[sale.id]} />
      {/if}
      {#if sale.receipt}
        <p class="t-caption receipt">{m.pos_void_receipt_note({ receipt: sale.receipt })}</p>
      {/if}
    {/each}
    {#if asksReason}
      <div class="reason">
        <Input label={m.pos_void_reason()} bind:value={reason} maxlength={200} />
      </div>
    {/if}
  {/snippet}
</ConfirmDialog>

<style>
  .sale {
    margin: var(--space-3) 0 0;
  }
  .receipt {
    margin: var(--space-3) 0 0;
    color: var(--color-warning-fg);
  }
  .reason {
    margin-top: var(--space-3);
  }
</style>
