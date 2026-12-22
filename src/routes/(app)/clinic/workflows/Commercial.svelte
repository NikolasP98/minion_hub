<script lang="ts">
  import { centsInputValue, clinicLocalIso } from '$lib/clinic/values';
  import { Card, Badge, Button } from '$lib/components/ui';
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
    requestId: string;
    rowId: string;
    now: string;
  } = $props();
  const args = $derived({ caseId: selected.id, revision: selected.revision, requestId, rowId });
  const body = $derived(selected.body);
  const localNow = $derived(clinicLocalIso(now).slice(0, 16));
  const money = (cents: number) => formatMoney(cents / 100, 'PEN');
  const sellers = $derived(['doctor', 'closer', 'commercial'].includes(role));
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

<Card>
  <h2 class="t-title">{m.clinic_flow_sale()}</h2>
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

{#if sellers && prices.length}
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
        {
          name: 'kind',
          label: m.clinic_flow_proposal_kind(),
          options: [
            { value: 'catalogue', label: m.clinic_flow_catalogue_item() },
            ...(role === 'doctor'
              ? [{ value: 'medical', label: m.clinic_flow_medical_recommendation() }]
              : []),
          ],
        },
      ]}
    />
  </Card>
{/if}
{#if sellers && offers.length}
  <Card>
    <h2 class="t-title">{m.clinic_flow_prepare_sale()}</h2>
    {#if !body.payments.length && !body.closedLines.length}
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
    {#if role === 'doctor'}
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
      label={m.clinic_flow_void_line()}
      fields={[
        {
          name: 'line',
          label: m.clinic_flow_sale_line(),
          options: summary.lines
            .filter((line) => line.paid === 0)
            .map((line) => ({ value: line.id, label: labelFor(line.id) })),
        },
        { name: 'reason', label: m.clinic_flow_change_reason(), required: true },
      ]}
    />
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
