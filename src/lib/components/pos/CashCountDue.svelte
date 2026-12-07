<script lang="ts">
  import { page } from '$app/state';
  import { invalidate } from '$app/navigation';
  import * as m from '$lib/paraglide/messages';
  import { Button, NumberInput } from '$lib/components/ui';
  import { Dialog } from '$lib/components/ui/foundations';
  import { canAct } from '$lib/access/can.svelte';
  import { isDenied } from '$lib/permissions';
  import { toastAsync } from '$lib/state/ui/toast.svelte';
  import { formatDate, formatMoney } from '$lib/utils/format';
  /** Prefix for the label ids that name each count field. */
  const uid = $props.id();

  // Spec 148 S2: an automatic close (midnight, or the first sale after it) records
  // counted = expected. When that shift took cash, nobody counted the drawer: the
  // next POS manager is asked once per session for the real figure.

  interface DueShift {
    id: string;
    closedAt: string | Date | null;
    expected: Record<string, number> | null;
  }
  interface PosMethodLike {
    id: string;
    label: string;
    takesTendered: boolean;
  }

  const DISMISS_KEY = 'pos-cash-count-later';
  function dismissedThisSession(): boolean {
    try {
      return sessionStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  }

  const due = $derived(
    Array.isArray(page.data.cashCountsDue) ? (page.data.cashCountsDue as DueShift[]) : [],
  );
  const shift = $derived(due[0] ?? null);
  const methods = $derived(
    isDenied(page.data.posSettings)
      ? []
      : (page.data.posSettings as { methods: PosMethodLike[] }).methods.filter(
          (mth) => mth.takesTendered && Object.hasOwn(shift?.expected ?? {}, mth.id),
        ),
  );

  let later = $state(dismissedThisSession());
  let counted = $state<Record<string, number>>({});
  let saving = $state(false);
  let open = $derived(Boolean(shift) && !later && canAct('pos', 'manage'));

  const dateLabel = $derived(
    shift?.closedAt ? formatDate(shift.closedAt, { dateStyle: 'medium' }) : '',
  );
  function expectedOf(id: string): number {
    return Number(shift?.expected?.[id] ?? 0);
  }
  // Blank = not counted yet (never 0): saving waits for a figure per drawer method.
  const complete = $derived(methods.every((mth) => Number.isFinite(counted[mth.id])));
  function difference(id: string): number | null {
    return Number.isFinite(counted[id])
      ? Math.round((counted[id] - expectedOf(id)) * 100) / 100
      : null;
  }
  function setCount(id: string, raw: string) {
    if (raw.trim() === '') delete counted[id];
    else counted[id] = Number(raw);
  }

  function remindLater() {
    later = true;
    try {
      sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* storage blocked: it asks again on the next page load */
    }
  }

  async function save() {
    if (!shift || saving || !complete) return;
    saving = true;
    try {
      await toastAsync(
        (async () => {
          const res = await fetch(`/api/pos/shifts/${shift.id}/cash-count`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              counted: Object.fromEntries(methods.map((mth) => [mth.id, counted[mth.id]])),
            }),
          });
          if (!res.ok) {
            const d = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(d.error ?? String(res.status));
          }
          counted = {};
          await invalidate('pos:shift');
        })(),
        {
          loading: `${m.pos_cash_count_save()}…`,
          getOutcome: () => ({ type: 'success', title: m.pos_cash_count_saved() }),
          onError: (err: unknown) => ({
            title: m.pos_cash_count_save(),
            description: err instanceof Error ? err.message : String(err),
          }),
        },
      );
    } finally {
      saving = false;
    }
  }
</script>

{#if shift && methods.length}
  <Dialog
    {open}
    title={m.pos_cash_count_title({ date: dateLabel })}
    description={m.pos_cash_count_hint()}
    size="sm"
    onclose={remindLater}
  >
    <div class="rows">
      {#each methods as mth (mth.id)}
        {@const diff = difference(mth.id)}
        <div class="row">
          <span class="method">{mth.label}</span>
          <span class="cell">
            <span class="lbl">{m.pos_shift_expected()}</span>
            <span class="num">{formatMoney(expectedOf(mth.id))}</span>
          </span>
          <label class="cell">
            <span id="{uid}-counted-{mth.id}" class="lbl">{m.pos_shift_counted()}</span>
            <NumberInput
              presentation="bare"
              labelledBy="{uid}-counted-{mth.id}"
              step={0.01}
              binding="controlled"
              nativeValue={counted[mth.id] ?? ''}
              oninput={(e) => setCount(mth.id, e.currentTarget.value)}
            />
          </label>
          <span class="cell">
            <span class="lbl">{m.pos_shift_difference()}</span>
            <span
              class="num"
              class:neg={diff != null && diff < 0}
              class:pos={diff != null && diff > 0}
            >
              {diff == null ? '—' : formatMoney(diff)}
            </span>
          </span>
        </div>
      {/each}
    </div>
    {#snippet footer()}
      <Button type="button" variant="ghost" onclick={remindLater}>{m.pos_cash_count_later()}</Button
      >
      <Button type="button" class="act primary" disabled={saving || !complete} onclick={save}
        >{m.pos_cash_count_save()}</Button
      >
    {/snippet}
  </Dialog>
{/if}

<style>
  .rows {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .row {
    display: grid;
    grid-template-columns: minmax(6rem, 1fr) repeat(3, minmax(5.5rem, 1fr));
    align-items: end;
    gap: var(--space-2);
  }
  .method {
    font-weight: 500;
    align-self: center;
    overflow-wrap: anywhere;
  }
  .cell {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    min-width: 0;
  }
  .lbl {
    font-size: var(--font-size-caption);
    color: var(--color-muted-foreground);
  }
  .num {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    line-height: var(--control-height-sm);
  }
  .cell :global(input) {
    width: 100%;
    min-width: 0;
    height: var(--control-height-sm);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-md, 6px);
    border: 1px solid var(--color-border);
    background: var(--color-canvas);
    color: var(--color-foreground);
    font-size: var(--font-size-body);
  }
  .neg {
    color: var(--color-brand);
  }
  .pos {
    color: var(--color-success);
  }
  @media (max-width: 560px) {
    .row {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .method {
      grid-column: 1 / -1;
    }
  }
</style>
