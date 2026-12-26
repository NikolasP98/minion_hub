<script lang="ts">
  import { deserialize } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { onMount } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { centsInputValue, clinicLocalIso } from '$lib/clinic/values';
  import { Card, Badge, Button } from '$lib/components/ui';
  import { ConfirmDialog } from '$lib/components/ui/foundations';
  import { Checkbox, Select } from '@minion-stack/ui';
  import { formatMoney } from '$lib/utils/format';
  import { clinicDate } from './dates';
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';
  import Command from './Command.svelte';
  import Fields from './Fields.svelte';

  type Selected = Extract<NonNullable<PageData['selected']>, { domain: 'commercial' }>;
  let {
    selected,
    role,
    handleCash,
    prices,
    options,
    summary,
    receiptScope,
    requestId,
    rowId,
    now,
  }: {
    selected: Selected;
    role: PageData['actor']['role'];
    handleCash: boolean;
    prices: PageData['prices'];
    options: PageData['options'];
    summary: PageData['summary'];
    receiptScope: string;
    requestId: string;
    rowId: string;
    now: string;
  } = $props();
  let pending = $state<string | null>(null);
  let checking = $state(false);
  let receipt = $state<'checking' | 'unknown' | 'committed' | 'discarded' | 'unavailable'>(
    'unknown',
  );
  let confirmingDiscard = $state(false);
  let mounted = false;
  const storageKey = $derived(`minion.clinic.receipt.${receiptScope}`);

  function remember(request: string | null) {
    pending = request;
    try {
      if (request) sessionStorage.setItem(storageKey, request);
      else sessionStorage.removeItem(storageKey);
    } catch {
      // Request authorization and idempotency stay on the server.
    }
  }

  onMount(() => {
    mounted = true;
    try {
      const stored = sessionStorage.getItem(storageKey);
      if (stored && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(stored)) {
        pending = stored;
        void checkReceipt();
      }
    } catch {
      // The mounted work area still supports receipt lookup without storage.
    }
    return () => {
      mounted = false;
    };
  });

  const onSave: SubmitFunction = ({ cancel, formData }) => {
    if (pending) return cancel();
    const key = String(formData.get('requestId'));
    remember(key);
    receipt = 'checking';
    return async ({ result, update }) => {
      if (!mounted || pending !== key) return;
      if (result.type === 'error' && (result.status === undefined || result.status >= 500)) {
        receipt = 'unknown';
        return;
      }
      remember(null);
      receipt = 'unknown';
      await update();
    };
  };

  async function checkReceipt(discard = false) {
    const key = pending;
    if (!key || checking) return;
    checking = true;
    try {
      const fields = new FormData();
      fields.set('caseId', selected.id);
      fields.set('requestId', key);
      if (discard) fields.set('decision', 'discard');
      const response = await fetch('?/commercialReceipt', {
        method: 'POST',
        headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: fields,
      });
      const result = deserialize(await response.text());
      if (!mounted || pending !== key) return;
      if (
        result.type === 'success' &&
        (result.data?.committed === true || result.data?.discarded === true)
      ) {
        await invalidateAll();
        if (!mounted || pending !== key) return;
        receipt = result.data.committed === true ? 'committed' : 'discarded';
        remember(null);
        return;
      } else receipt = result.type === 'success' ? 'unknown' : 'unavailable';
    } catch {
      receipt = 'unavailable';
    } finally {
      checking = false;
    }
    if (discard) throw new Error('Commercial closure requires verification');
  }

  const args = $derived({
    caseId: selected.id,
    revision: selected.revision,
    requestId,
    rowId,
    onSave,
    locked: pending !== null,
  });
  const body = $derived(selected.body);
  const localNow = $derived(clinicLocalIso(now).slice(0, 16));
  const money = (cents: number) => formatMoney(cents / 100, 'PEN');
  const sellers = $derived(['closer', 'commercial'].includes(role));
  const cashiers = $derived(handleCash && ['cashier', 'commercial'].includes(role));
  const followUp = $derived(['closer', 'commercial'].includes(role));
  const methods = $derived(
    options.filter((o) => o.kind === 'payment').map((o) => ({ value: o.key, label: o.label })),
  );
  const discounts = $derived([
    { value: '', label: m.clinic_flow_none() },
    ...options.filter((o) => o.kind === 'discount').map((o) => ({ value: o.key, label: o.label })),
  ]);
  const offers = $derived(
    body.offers
      .filter((offer) => offer.status === 'available')
      .map((offer) => ({
        ...offer,
        price: prices.find((price) => price.product === offer.product),
      }))
      .filter((offer) => offer.price !== undefined),
  );
  let chosen = $state<string[]>([]);
  const selectedOffers = $derived(offers.filter((offer) => chosen.includes(offer.id)));
  const due = $derived(summary?.lines.filter((line) => line.open > 0) ?? []);
  // TODO(handoff): Qualify the native plan handoff and paid batch adjustments
  // against source allocation and stock rules. See the clinic parity proposal.
  const labelFor = (id: string) =>
    body.lines.find((line) => line.id === id)?.label ??
    offers.find((offer) => offer.id === id)?.price?.label ??
    id;
  const adjustments = $derived(
    body.payments.flatMap((p) =>
      p.allocations.map((a) => ({
        ...a,
        paymentId: p.id,
        remaining:
          a.amount -
          body.movements
            .flatMap((movement) => movement.allocations)
            .filter((entry) => entry.allocation === a.id)
            .reduce((sum, entry) => sum + entry.amount, 0),
      })),
    ),
  );
  const scheduled = $derived(body.followUps.filter((row) => row.status === 'scheduled'));
  const recommended = $derived(
    body.offers.filter((row) => row.kind === 'medical' && row.status === 'available'),
  );
  let selectedFollowUp = $state('');
  const original = $derived(scheduled.find((row) => row.id === selectedFollowUp));
</script>

{#if pending}
  <Card class="grid gap-2">
    <p role="status">
      {receipt === 'unavailable'
        ? m.clinic_flow_receipt_unavailable()
        : m.clinic_flow_receipt_unknown()}
    </p>
    <Button
      type="button"
      variant="secondary"
      loading={checking}
      disabled={receipt === 'checking'}
      onclick={() => checkReceipt()}
    >
      {m.clinic_flow_check_receipt()}
    </Button>
    <Button
      type="button"
      variant="secondary"
      disabled={checking || receipt === 'checking'}
      onclick={() => (confirmingDiscard = true)}
    >
      {m.clinic_flow_discard_request()}
    </Button>
  </Card>
{:else if receipt === 'committed'}
  <p role="status">{m.clinic_flow_receipt_confirmed()}</p>
{:else if receipt === 'discarded'}
  <p role="status">{m.clinic_flow_receipt_discarded()}</p>
{/if}

<ConfirmDialog
  bind:open={confirmingDiscard}
  title={m.clinic_flow_discard_request()}
  message={m.clinic_flow_discard_explanation()}
  confirmLabel={m.clinic_flow_discard_request()}
  failureMessage={m.clinic_flow_receipt_unavailable()}
  onconfirm={() => checkReceipt(true)}
/>

<Card>
  <h2 class="t-title">
    {role === 'doctor' ? m.clinic_flow_medical_recommendation() : m.clinic_flow_sale()}
  </h2>
  {#if summary}
    <Badge>{m.clinic_flow_status_label({ status: summary.status })}</Badge>
    <p>
      {m.clinic_flow_total()}: {money(summary.total)} · {m.clinic_flow_paid()}: {money(
        summary.paid,
      )} · {m.clinic_flow_balance()}: {money(summary.open)}
    </p>
  {/if}
  {#each body.lines as line (line.id)}
    <p>
      {line.label} · {line.qty} × {money(line.quoted)}{#if !line.active}
        · {m.clinic_flow_voided()}{/if}
    </p>
    <p class="t-caption">{m.clinic_flow_sale_line()}: {line.id}</p>
  {/each}
  {#each body.payments as payment (payment.id)}
    <p>{clinicDate(payment.at)} · {payment.method} · {money(payment.received)}</p>
    {#each payment.allocations as allocation (allocation.id)}<p>
        {labelFor(allocation.line)} · {money(allocation.amount)}
      </p>{/each}
  {/each}
  {#each body.movements as entry}
    <p>
      {clinicDate(entry.at)} · {entry.mode === 'refund'
        ? m.clinic_flow_refund()
        : m.clinic_flow_reverse()} · {entry.reason}
    </p>
    {#each entry.allocations as adjustment}<p>
        {labelFor(
          adjustments.find((a) => a.id === adjustment.allocation)?.line ?? adjustment.allocation,
        )} · {money(adjustment.amount)}
      </p>{/each}
  {/each}
</Card>

{#if (sellers || role === 'doctor') && prices.length}
  <Card>
    <h2 class="t-title">{m.clinic_flow_proposal()}</h2>
    <Command
      {...args}
      action="offer"
      label={m.clinic_flow_proposal()}
      fields={[
        {
          name: 'product',
          label: m.clinic_flow_catalogue_item(),
          options: prices.map((p) => ({ value: p.product, label: p.label })),
        },
      ]}
    >
      <input type="hidden" name="kind" value={role === 'doctor' ? 'medical' : 'catalogue'} />
    </Command>
  </Card>
{/if}
{#if role === 'doctor' && offers.length}
  <Card>
    <Command
      {...args}
      action="evaluate"
      label={m.clinic_flow_evaluate()}
      fields={[
        {
          name: 'rowId',
          label: m.clinic_flow_proposal(),
          options: offers.map((o) => ({ value: o.id, label: o.price?.label ?? o.id })),
        },
        {
          name: 'approved',
          label: m.clinic_flow_evaluate(),
          options: [
            { value: 'true', label: m.clinic_flow_approved() },
            { value: 'false', label: m.clinic_flow_not_approved() },
          ],
        },
      ]}
    />
  </Card>
{/if}
{#if sellers && offers.length}
  <Card>
    <h2 class="t-title">{m.clinic_flow_prepare_sale()}</h2>
    {#if !body.pricingLocked && !body.payments.length && !body.closedLines.length}
      <div class="flex flex-wrap gap-2" role="group" aria-label={m.clinic_flow_choose_offers()}>
        {#each offers as offer (offer.id)}
          <Button
            type="button"
            variant="secondary"
            aria-pressed={chosen.includes(offer.id)}
            onclick={() =>
              (chosen = chosen.includes(offer.id)
                ? chosen.filter((id) => id !== offer.id)
                : [...chosen, offer.id])}
          >
            {offer.price?.label} · {money(offer.price?.unit ?? 0)}
          </Button>
        {/each}
      </div>
      {#if selectedOffers.length}
        <Command {...args} action="sale" label={m.clinic_flow_calculate_sale()}>
          {#each selectedOffers as offer (offer.id)}
            <fieldset class="grid gap-2">
              <legend>{offer.price?.label}</legend>
              <input type="hidden" name="line" value={offer.id} />
              <input type="hidden" name="product" value={offer.product} />
              <input type="hidden" name="quoted" value={centsInputValue(offer.price?.unit ?? 0)} />
              <Fields
                fields={[
                  {
                    name: 'qty',
                    label: m.clinic_flow_quantity(),
                    value: String(body.lines.find((l) => l.id === offer.id)?.qty ?? 1),
                    required: true,
                  },
                  {
                    name: 'discount',
                    label: m.clinic_flow_discount(),
                    value: centsInputValue(
                      body.lines.find((l) => l.id === offer.id)?.discount ?? 0,
                    ),
                  },
                  { name: 'discountKey', label: m.clinic_flow_discount_type(), options: discounts },
                ]}
              />
            </fieldset>
          {/each}
        </Command>
      {/if}
    {/if}

    <Command
      {...args}
      action="decline"
      label={m.clinic_flow_decline()}
      fields={[
        {
          name: 'rowId',
          label: m.clinic_flow_proposal(),
          options: offers.map((o) => ({ value: o.id, label: o.price?.label ?? o.id })),
        },
      ]}
    />
  </Card>
{/if}

{#if cashiers && due.length && methods.length}
  <Card>
    <h2 class="t-title">{m.clinic_flow_split()}</h2>
    <Command
      {...args}
      action="payment"
      label={m.clinic_flow_record_payment()}
      fields={[
        { name: 'method', label: m.pos_clinic_allocation_method(), options: methods },
        { name: 'amount', label: m.clinic_flow_received(), required: true },
      ]}
    >
      {#each due as line (line.id)}
        <input type="hidden" name="line" value={line.id} />
        <input type="hidden" name="allocation" value={`${rowId}/${line.id}`} />
        <Fields fields={[{ name: 'part', label: `${labelFor(line.id)} · ${money(line.open)}` }]} />
      {/each}
    </Command>
  </Card>
{/if}
{#if cashiers && methods.length && adjustments.some((part) => part.remaining > 0)}
  <Card>
    <h2 class="t-title">{m.clinic_flow_adjustments()}</h2>
    {#each body.payments as payment, index (payment.id)}
      {@const available = adjustments.filter(
        (part) => part.paymentId === payment.id && part.remaining > 0,
      )}
      {#if available.length}
        <details>
          <summary class="t-label"
            >{m.clinic_flow_print_payment({ number: String(index + 1) })} · {clinicDate(
              payment.at,
            )}</summary
          >
          <Command
            {...args}
            action="adjust"
            label={m.clinic_flow_adjustments()}
            fields={[
              {
                name: 'mode',
                label: m.clinic_flow_adjustments(),
                options: [
                  { value: 'refund', label: m.clinic_flow_refund() },
                  { value: 'reverse', label: m.clinic_flow_reverse() },
                ],
              },
              { name: 'method', label: m.pos_clinic_allocation_method(), options: methods },
              { name: 'reason', label: m.clinic_flow_change_reason(), required: true },
            ]}
          >
            {#each available as part (part.id)}
              <input type="hidden" name="adjustmentAllocation" value={part.id} />
              <Fields
                fields={[
                  {
                    name: 'adjustmentAmount',
                    label: `${labelFor(part.line)} · ${money(part.remaining)}`,
                  },
                ]}
              />
            {/each}
            <Checkbox name="confirmed" label={m.clinic_flow_confirm_refund()} />
          </Command>
        </details>
      {/if}
    {/each}
  </Card>
{/if}
{#if cashiers && summary?.lines.some((line) => line.paid === 0)}
  <Card>
    <Command
      {...args}
      action="void"
      label={m.clinic_flow_void_selected()}
      fields={[{ name: 'reason', label: m.clinic_flow_change_reason(), required: true }]}
    >
      <fieldset class="grid gap-2">
        <legend>{m.clinic_flow_sale_line()}</legend>
        {#each summary.lines.filter((line) => line.paid === 0) as line (line.id)}
          <Checkbox name="line" value={line.id} label={labelFor(line.id)} />
        {/each}
      </fieldset>
    </Command>
  </Card>
{/if}
{#if followUp && recommended.length}
  <Card>
    <h2 class="t-title">{m.clinic_flow_follow_up()}</h2>
    {#each body.followUps as row (row.id)}<p>
        {clinicDate(row.at)} · {row.status} · {row.result}
      </p>{/each}
    {#if scheduled.length}
      <Select
        label={m.clinic_flow_scheduled_follow_up()}
        bind:value={selectedFollowUp}
        options={[
          { value: '', label: m.clinic_flow_none() },
          ...scheduled.map((row) => ({ value: row.id, label: clinicDate(row.at) })),
        ]}
      />
    {/if}
    <Command
      {...args}
      rowId={original?.id ?? rowId}
      action="follow-up"
      label={m.clinic_flow_follow_up()}
      fields={[
        {
          name: 'offer',
          label: m.clinic_flow_medical_recommendation(),
          value: original?.offer,
          options: recommended.map((r) => ({ value: r.id, label: labelFor(r.id) })),
        },
        {
          name: 'status',
          label: m.clinic_reception_status(),
          options: [
            { value: 'scheduled', label: m.clinic_flow_schedule() },
            { value: 'completed', label: m.clinic_flow_contacted() },
            { value: 'cancelled', label: m.clinic_flow_cancelled() },
          ],
        },
        {
          name: 'at',
          label: m.clinic_flow_date(),
          type: 'datetime-local',
          value: localNow,
          required: true,
        },
        {
          name: 'result',
          label: m.clinic_flow_result(),
          options: [
            { value: '', label: m.clinic_flow_none() },
            { value: 'CONTACTADO', label: m.clinic_flow_contacted() },
            { value: 'NO_CONTACTAR', label: m.clinic_flow_no_contact() },
          ],
        },
        { name: 'summary', label: m.clinic_flow_paper_summary(), type: 'long' },
      ]}
    />
  </Card>
{/if}
