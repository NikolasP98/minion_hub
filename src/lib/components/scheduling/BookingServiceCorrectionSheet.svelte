<script lang="ts" module>
  export type CorrectionHint = {
    bookingId: string;
    lineId: string;
    productId: string;
    description: string;
    ticketLabel: string | null;
    ticketId: string;
  };
  type Candidate = { id: string; title: string; length?: number; productId?: string | null };
  type Choice = { parentItemId: string; group: string; childItemId: string | null };
  type Prompt = {
    parentItemId: string;
    group: string;
    label: string;
    optional: boolean;
    options: { id: string; name: string }[];
  };
  type Selection = (
    | { mode: 'in_place'; toProductId: string; ticketLineId?: string }
    | { mode: 'in_place'; toEventTypeId: string; ticketLineId?: string }
    | { mode: 'adopt'; replacementBookingId: string }
  ) & { ticketLineId?: string; choices?: Choice[] };
  export type CorrectionRequest = {
    bookingId: string;
    eventTypeId?: string;
    mode: Selection['mode'] | 'receipt';
    replacements?: Candidate[];
    hint?: CorrectionHint;
    direct?: boolean;
    receiptId?: string;
  };
  type Summary = {
    mode: Selection['mode'];
    originalBookingId: string;
    survivingBookingId: string;
    previousTitle: string | null;
    nextTitle: string;
    saleLine: {
      ticketId: string;
      humanId: string | null;
      currency: string;
      action:
        'link' | 'link_and_substitute' | 'move' | 'keep' | 'substitute' | 'move_and_substitute';
      money: { total: string };
    } | null;
    stockLines?: {
      itemId: string;
      itemName: string;
      qty: string;
      action: 'reverse' | 'issue' | 'retain' | 'reserve';
    }[];
  };
  type Preview = Summary & {
    previewHash: string;
    stock: {
      reverse: string | null;
      issue: boolean;
      retain: string | null;
      reserve: boolean;
      recipe: Array<{ itemId: string; itemName?: string; qty: string }>;
    };
  };
  export type BookingCorrectionReceipt = Summary & {
    correctionId: string;
    reversedEntryId: string | null;
    issuedEntryId: string | null;
    retainedEntryId: string | null;
    reason: string;
  };
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { ArrowRight } from 'lucide-svelte';
  import { Badge, Button, Input, Picker, Select, Spinner, iconSizes } from '$lib/components/ui';
  import { Sheet } from '$lib/components/ui/foundations';
  import * as m from '$lib/paraglide/messages';
  import { formatMoney } from '$lib/utils/format';
  import { toastSuccess } from '$lib/state/ui/toast.svelte';
  import { bookingHref, retiredServiceHref } from './kit/booking-href';
  import { serviceColumns } from './service-picker-columns';

  let {
    request,
    onclose,
    onapplied,
    onreceipt,
  }: {
    request: CorrectionRequest;
    onclose: () => void;
    onapplied: (receipt: BookingCorrectionReceipt) => void | Promise<void>;
    onreceipt: (receipt: BookingCorrectionReceipt) => void;
  } = $props();

  let pickerOpen = $state(false);
  let sheetOpen = $state(false);
  let movedToSheet = false;
  let busy = $state(false);
  let operationKey = '';
  let failure = $state<{
    message: string;
    ticketId: string | null;
    prompts?: Prompt[];
    lineChoice?: { id: string; ticketLabel: string };
  } | null>(null);
  let replies = $state<Record<string, string>>({});
  let preview = $state<Preview | null>(null);
  let receipt = $state<BookingCorrectionReceipt | null>(null);
  let selected = $state<Selection | null>(null);
  let reason = $state('mistake');
  let customReason = $state('');
  let hint = $state<CorrectionHint | null>(null);
  const columns = serviceColumns<Candidate>();
  const base = $derived(`/api/scheduling/bookings/${request.bookingId}/service-correction`);
  const picked = $derived(new Set(request.eventTypeId ? [request.eventTypeId] : []));
  const reasons = $derived([
    { value: 'mistake', label: m.sched_correction_reason_mistake() },
    { value: 'changed', label: m.sched_correction_reason_changed() },
    { value: 'other', label: m.sched_correction_reason_other() },
  ]);
  const summary = $derived(receipt ?? preview);
  const previousHref = $derived(
    receipt?.mode === 'adopt'
      ? retiredServiceHref(receipt.survivingBookingId, receipt.originalBookingId)
      : receipt
        ? bookingHref(receipt.originalBookingId)
        : undefined,
  );
  const saleLineAction = {
    link: m.sched_correction_line_link,
    link_and_substitute: m.sched_correction_line_link_substitute,
    move: m.sched_correction_line_move,
    keep: m.sched_correction_line_keep,
    substitute: m.sched_correction_line_substitute,
    move_and_substitute: m.sched_correction_line_move_substitute,
  };

  async function errorOf(response: Response) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
      detail?: {
        ticketId?: string;
        item?: string;
        requested?: string | number;
        cause?: string;
        lineId?: string;
        ticketLabel?: string;
      };
      recipePrompts?: Prompt[];
    } | null;
    return {
      message:
        body?.error === 'negative_stock' && body.detail?.item && body.detail.requested != null
          ? m.sched_correction_error_stock_item({
              item: body.detail.item,
              quantity: String(body.detail.requested),
            })
          : (body?.message ?? m.sched_correction_error_manual()),
      ticketId: body?.error === 'price_change_not_allowed' ? (body.detail?.ticketId ?? null) : null,
      prompts: body?.error === 'choice_required' ? body.recipePrompts : undefined,
      lineChoice:
        body?.error === 'line_not_linkable' &&
        body.detail?.cause === 'select_sold_service' &&
        body.detail.lineId
          ? { id: body.detail.lineId, ticketLabel: body.detail.ticketLabel || '—' }
          : undefined,
    };
  }

  async function options(query: string) {
    if (request.mode === 'adopt') {
      const rows = (request.replacements ?? []).filter((row) =>
        row.title.toLowerCase().includes(query.toLowerCase()),
      );
      return { rows, total: rows.length };
    }
    const [types, current] = await Promise.all([
      fetch('/api/scheduling/event-types', { cache: 'no-store' }),
      hint ? null : fetch(`/api/scheduling/bookings/${request.bookingId}`, { cache: 'no-store' }),
    ]);
    if (!types.ok) throw new Error(m.sched_write_failed());
    if (current?.ok) {
      const payload: { serviceCorrectionHint?: CorrectionHint | null } = await current.json();
      hint = payload.serviceCorrectionHint ?? null;
    }
    const { eventTypes }: { eventTypes: (Candidate & { active?: boolean })[] } = await types.json();
    const rows = eventTypes.filter(
      (row) =>
        row.active !== false &&
        row.productId &&
        row.title.toLowerCase().includes(query.toLowerCase()),
    );
    if (hint?.productId) {
      const id = hint.productId;
      rows.sort((a, b) => Number(b.productId === id) - Number(a.productId === id));
    }
    return { rows, total: rows.length };
  }

  async function stage(selection: Selection) {
    movedToSheet = true;
    pickerOpen = false;
    selected = selection;
    operationKey = crypto.randomUUID();
    sheetOpen = true;
    busy = true;
    preview = null;
    failure = null;
    try {
      const response = await fetch(`${base}/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(selection),
        cache: 'no-store',
      });
      if (response.ok) preview = await response.json();
      else failure = await errorOf(response);
    } catch {
      failure = { message: m.sched_write_failed(), ticketId: null };
    } finally {
      busy = false;
    }
  }

  function pick(candidate: Candidate) {
    if (request.mode === 'adopt') {
      void stage({ mode: 'adopt', replacementBookingId: candidate.id });
    } else {
      void stage({
        mode: 'in_place',
        toEventTypeId: candidate.id,
        ...(hint && hint.productId === candidate.productId ? { ticketLineId: hint.lineId } : {}),
      });
    }
  }

  const promptKey = (prompt: Pick<Prompt, 'parentItemId' | 'group'>) =>
    JSON.stringify([prompt.parentItemId, prompt.group]);
  function submitChoices() {
    if (busy || !selected || !failure?.prompts?.length) return;
    const merged = new Map((selected.choices ?? []).map((answer) => [promptKey(answer), answer]));
    for (const prompt of failure.prompts) {
      const value = replies[promptKey(prompt)];
      if (!value) return;
      merged.set(promptKey(prompt), {
        parentItemId: prompt.parentItemId,
        group: prompt.group,
        childItemId: value === 'omit' ? null : value,
      });
    }
    void stage({ ...selected, choices: [...merged.values()] });
  }

  async function confirm() {
    if (busy || !selected || !preview) return;
    const value =
      reason === 'other'
        ? customReason.trim()
        : (reasons.find((row) => row.value === reason)?.label ?? '');
    if (!value) return;
    busy = true;
    failure = null;
    try {
      const response = await fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          selection: selected,
          operationKey,
          previewHash: preview.previewHash,
          reason: value,
        }),
        cache: 'no-store',
      });
      if (!response.ok) failure = await errorOf(response);
      else {
        const result: { receipt: BookingCorrectionReceipt } = await response.json();
        receipt = result.receipt;
        preview = null;
        toastSuccess(m.sched_correction_completed(), undefined, {
          action: {
            label: m.sched_correction_receipt_link(),
            onClick: () => onreceipt(result.receipt),
          },
        });
        await onapplied(result.receipt);
      }
    } catch {
      failure = { message: m.sched_write_failed(), ticketId: null };
    } finally {
      busy = false;
    }
  }

  async function loadReceipt(id: string) {
    movedToSheet = true;
    sheetOpen = true;
    busy = true;
    try {
      const response = await fetch(`${base}?receiptId=${encodeURIComponent(id)}`, {
        cache: 'no-store',
      });
      if (response.ok) receipt = await response.json();
      else failure = await errorOf(response);
    } catch {
      failure = { message: m.sched_write_failed(), ticketId: null };
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    hint = request.hint ?? null;
    if (request.mode === 'receipt' && request.receiptId) {
      void loadReceipt(request.receiptId);
    } else if (request.mode === 'in_place' && request.direct && hint) {
      void stage({ mode: 'in_place', toProductId: hint.productId, ticketLineId: hint.lineId });
    } else {
      pickerOpen = true;
    }
  });
</script>

<Picker
  bind:open={pickerOpen}
  title={request.mode === 'adopt'
    ? m.sched_correction_select_appointment()
    : m.sched_correction_select_service()}
  {columns}
  loadRows={options}
  selectionMode="single"
  pickedIds={request.mode === 'in_place' ? picked : undefined}
  getRowId={(row) => row.id}
  onPick={pick}
  onclose={() => {
    if (!movedToSheet) onclose();
  }}
  storageKey="sched-service-correction"
/>

<Sheet
  bind:open={sheetOpen}
  size="sm"
  title={receipt
    ? m.sched_correction_receipt()
    : request.mode === 'adopt'
      ? m.sched_correction_adopt()
      : m.sched_correction_same()}
  dismissible={!busy}
  {onclose}
>
  <div class="correction-content">
    {#if busy && !summary}
      <Spinner label={m.common_loading()} />
    {/if}
    {#if summary}
      {#if receipt}<Badge variant="semantic" value="success">{m.sched_correction_completed()}</Badge
        >{/if}
      <div class="correction-summary">
        {#if previousHref}
          <Button variant="ghost" size="xs" href={previousHref}
            >{summary.previousTitle ?? '—'}</Button
          >
        {:else}
          <span class="t-caption">{summary.previousTitle ?? '—'}</span>
        {/if}
        <ArrowRight size={iconSizes.sm} aria-hidden="true" />
        {#if receipt && summary.mode === 'adopt' && bookingHref(summary.survivingBookingId)}
          <Button variant="ghost" size="xs" href={bookingHref(summary.survivingBookingId)}
            >{summary.nextTitle}</Button
          >
        {:else}
          <span class="t-label">{summary.nextTitle}</span>
        {/if}
      </div>
      {#if summary.mode === 'adopt'}<p class="t-caption">{m.sched_correction_adopt_note()}</p>{/if}
      <p class="t-label">{m.sched_correction_money_unchanged()}</p>
      {#if summary.saleLine}
        <p class="t-caption">
          {summary.saleLine.humanId ?? ''} ·
          {formatMoney(Number(summary.saleLine.money.total), summary.saleLine.currency)}
        </p>
        <p class="t-caption">{saleLineAction[summary.saleLine.action]?.()}</p>
      {/if}
      {#if preview}
        <ul class="correction-stock t-caption">
          {#if preview.stock.reverse}<li>{m.sched_correction_stock_reverse()}</li>{/if}
          {#if preview.stock.issue}<li>{m.sched_correction_stock_issue()}</li>{/if}
          {#if preview.stock.retain}<li>{m.sched_correction_stock_keep()}</li>{/if}
          {#if preview.stock.reserve}<li>{m.sched_correction_stock_reserve()}</li>{/if}
          {#if !preview.stock.reverse && !preview.stock.issue && !preview.stock.retain && !preview.stock.reserve}
            <li>{m.sched_correction_stock_none()}</li>
          {/if}
          {#each summary.stockLines ?? [] as row (`${row.action}:${row.itemId}`)}
            <li>
              {row.action === 'reverse' ? '+' : row.action === 'issue' ? '−' : ''}{row.qty} · {row.itemName}
            </li>
          {/each}
        </ul>
        <div aria-label={m.sched_correction_reason()} role="group" class="correction-reasons">
          {#each reasons as option (option.value)}
            <Button
              variant={reason === option.value ? 'secondary' : 'outline'}
              size="sm"
              aria-pressed={reason === option.value}
              onclick={() => (reason = option.value)}
            >
              {option.label}
            </Button>
          {/each}
        </div>
        {#if reason === 'other'}
          <Input
            aria-label={m.sched_correction_reason_other()}
            bind:value={customReason}
            maxlength={1000}
          />
        {/if}
      {:else if receipt}
        {#if summary.stockLines?.length}
          <ul class="correction-stock t-caption">
            {#each summary.stockLines as row (`${row.action}:${row.itemId}`)}
              <li>
                {row.action === 'reverse' ? '+' : row.action === 'issue' ? '−' : ''}{row.qty} · {row.itemName}
              </li>
            {/each}
          </ul>
        {/if}
        <p class="t-caption">{receipt.reason}</p>
        <p class="t-mono">{receipt.correctionId}</p>
      {/if}
    {/if}
    {#if failure}
      <p role="alert" class="t-caption correction-error">{failure.message}</p>
      {#if failure.lineChoice && selected}
        {@const selection = { ...selected, ticketLineId: failure.lineChoice.id }}
        <Button variant="outline" size="sm" onclick={() => stage(selection)}>
          {m.sched_correction_preview_sold_line({ ticket: failure.lineChoice.ticketLabel })}
        </Button>
      {/if}
      {#if failure.prompts?.length}
        {#each failure.prompts as prompt (promptKey(prompt))}
          {@const key = promptKey(prompt)}
          <Select
            label={prompt.label || prompt.options[0]?.name || m.sched_correction_error_choice()}
            value={replies[key] ?? ''}
            onchange={(value) => (replies[key] = String(value))}
            options={[
              { value: '', label: '—', disabled: true },
              ...prompt.options.map((option) => ({ value: option.id, label: option.name })),
              ...(prompt.optional
                ? [{ value: 'omit', label: m.sched_correction_skip_ingredient() }]
                : []),
            ]}
          />
        {/each}
        <Button
          variant="outline"
          disabled={busy || failure.prompts.some((prompt) => !replies[promptKey(prompt)])}
          onclick={submitChoices}>{m.sched_book_continue()}</Button
        >
      {/if}
      {#if failure.ticketId}
        <Button
          href={`/pos/tickets/${failure.ticketId}?review=service-correction`}
          variant="outline"
          size="sm"
        >
          {m.sched_correction_review_sale()}
        </Button>
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    {#if preview && !receipt}
      <Button
        type="button"
        variant="primary"
        loading={busy}
        disabled={busy || (reason === 'other' && !customReason.trim())}
        onclick={confirm}
      >
        {m.common_confirm()}
      </Button>
    {/if}
  {/snippet}
</Sheet>

<style>
  .correction-content {
    display: grid;
    gap: var(--space-3);
  }
  .correction-summary,
  .correction-reasons {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .correction-stock {
    border-block: 1px solid var(--color-border);
    padding-block: var(--space-2);
    font-variant-numeric: tabular-nums;
  }
  .correction-error {
    color: var(--color-danger-fg);
  }
</style>
