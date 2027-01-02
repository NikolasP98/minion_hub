<script lang="ts">
  /**
   * "Mark completed" → confirm what was actually consumed (owner ask
   * 2026-09-25). Every completion passes through here so the realized stock is
   * a confirmed number, not an assumption: each row shows the service's DEFAULT
   * consumption as the reference and an editable ACTUAL beside it (the gauge
   * when the item is diagram-enabled, a numeric field otherwise), with a
   * one-click reset back to the default. Expected stays on the accrual row and
   * actual becomes the stock entry, so expected-vs-reality variance is
   * analysable later.
   *
   * Rows come from each MEMBER's completion preview
   * (`GET {apiBase}/[memberId]/complete`): its OPEN accruals plus its service's
   * default consumption map — a visit is led by a no-consumption service (e.g.
   * "Control") with the real treatment riding as a member, so completion must
   * confirm every member's stock, not just the lead's (owner-reported
   * 2026-10-14). The preview reads the server's own service and returns a
   * `completionRevision` from the same snapshot; Confirm sends ONE POST with
   * every member's revision and rows (`completionLinesFor` splits the merged
   * list back out per member), and the server completes all of them or none.
   * If an appointment changed since (a service correction, a new reservation),
   * it answers 409 `completion_stale` and writes nothing: the dialog asks for a
   * reload and a new confirmation, never re-sending the old rows. Any other
   * refusal of a visit names the service that caused it. A shortage refuses
   * nothing: the visit completes and the warning names each short service.
   *
   * Spec 133 (coordinator C1): a member whose supplies already left with the
   * sale that charges it (`issuedAtSale`) shows one line naming that sale in
   * place of its rows and posts none of them; the server issues nothing for it.
   *
   * A member charged with more than one unit (`sold`) already comes with its
   * quantities following the sale; the dialog says so ("Sold: 2") and shows
   * what another appointment of that sale already used. Each member is read
   * with the ones before it (`?after=`), so members of one visit that share a
   * sale split its quantity instead of each proposing all of it.
   *
   * A member the server reports as `noRecipe` (stock visible, nothing reserved,
   * no recipe on its service) is named with a link to its catalog entry:
   * completing it deducts nothing, and saying so beats a silent zero (FACES
   * 2026-12-17, two Botox services created without supplies).
   */
  import { RotateCcw } from 'lucide-svelte';
  import { untrack, type Snippet } from 'svelte';
  import { Button, Link, NumberInput, Spinner, iconSizes } from '$lib/components/ui';
  import { Dialog } from '$lib/components/ui/foundations';
  import ConsumptionGauge from '$lib/components/stock/ConsumptionGauge.svelte';
  import CheckpointNote from '$lib/components/stock/CheckpointNote.svelte';
  import { gaugeMax } from '$lib/components/stock/stock-ui';
  import * as m from '$lib/paraglide/messages';
  import { z } from 'zod';
  import {
    completionLinesFor,
    mergeConsumptionRows,
    shortageItemsText,
    shortageQty,
    type CompleteRefusal,
    type CompleteResult,
    type ConsumptionRow,
  } from './consumption-lines';

  export type ConfirmMember = { bookingId: string; productId: string | null; title: string };

  type Props = {
    /** Non-null opens the dialog and triggers the reads. */
    bookingId: string | null;
    /** Unused for reads: the preview reads the server's own service. Kept for callers. */
    productId?: string | null;
    /** A visit's services to confirm/complete together — one section per
     *  member, one `/complete` POST for all. Omit for the single-booking
     *  sugar (`bookingId`/`productId` become the one member). */
    members?: ConfirmMember[];
    /** Complete endpoint base: the POS calendar passes `/api/pos/appointments`
     *  so POS capabilities gate it (default: scheduling). */
    apiBase?: string;
    onclose: () => void;
    /** Completion succeeded — the host refreshes and surfaces `stockWarning`. */
    oncompleted: (result: CompleteResult) => void | Promise<void>;
    fetcher?: typeof fetch;
    /** Where the form is drawn. Omit for the modal `Dialog`; pass it to put the same rows and
     *  confirm button inside a page (which then has no Cancel: there is nothing to close). */
    frame?: Snippet<[{ body: Snippet; footer: Snippet }]>;
    /** Extra line under a row, for example what is left in stock. */
    rowNote?: Snippet<[ConsumptionRow, readonly ConsumptionRow[]]>;
  };

  let {
    bookingId,
    productId = null,
    members: membersProp,
    apiBase = '/api/scheduling/bookings',
    onclose,
    oncompleted,
    fetcher = (...args) => fetch(...args),
    frame,
    rowNote,
  }: Props = $props();

  const members = $derived(membersProp ?? (bookingId ? [{ bookingId, productId, title: '' }] : []));

  let rows = $state<ConsumptionRow[]>([]);
  /** bookingId → sale number whose movement already carried that member's supplies. */
  let soldWith = $state<Record<string, string>>({});
  const anySold = $derived(Object.keys(soldWith).length > 0);
  /** bookingId → its service's product (null when unlinked) for members with nothing to deduct. */
  let noRecipe = $state<Record<string, string | null>>({});
  type Sold = { units: number; usedElsewhere: Record<string, number> };
  /** bookingId → the sale quantity its proposed rows follow. */
  let sold = $state<Record<string, Sold>>({});
  const anyNoRecipe = $derived(Object.keys(noRecipe).length > 0);
  let loading = $state(false);
  let busy = $state(false);
  let err = $state<string | null>(null);
  /** The rows could not be read: confirming now would post an empty list. */
  let loadError = $state(false);

  /** bookingId → the `completionRevision` its rows were read with (one per member). */
  let revisions: Record<string, string> = {};
  /** The server refused a stale revision: the rows must be reloaded and re-confirmed. */
  let stale = $state(false);
  /** The visit's service that refused, when the server names one. */
  let refused = $state<ConfirmMember | null>(null);

  type PreviewRow = {
    itemId: string;
    itemName: string;
    uom: string;
    consumptionUom: string | null;
    unitsPerStockUom: number | null;
    subunitsPerStockUom: number | null;
    diagramEnabled: boolean;
  };
  type Preview = {
    completionRevision: string;
    warehouseId?: string | null;
    productId?: string | null;
    noRecipe?: boolean;
    sold?: Sold | null;
    issuedAtSale: { humanId: string } | null;
    accruals: (PreviewRow & { qtyConsumption: number })[];
    defaults: (PreviewRow & { qtyPerUnit: number })[];
    checkpoints?: unknown;
  };
  const checkpointsSchema = z.record(
    z.string(),
    z.object({
      countId: z.uuid(),
      humanId: z.string().min(1),
      countedAt: z.iso.datetime(),
      timeZone: z.string().min(1),
    }),
  );

  /**
   * One read: `GET …/[id]/complete` returns the rows AND the revision that
   * binds them from one server snapshot, with the server's own service (not
   * this dialog's possibly old `productId` prop). Rows and revision are only
   * ever replaced together.
   */
  async function loadRows(
    id: string,
    after: string[],
  ): Promise<{
    rows: Omit<ConsumptionRow, 'bookingId'>[];
    soldWith: string | null;
    revision: string;
    noRecipe?: { productId: string | null };
    sold?: Sold | null;
  }> {
    const res = await fetcher(
      `${apiBase}/${id}/complete${after.length ? `?after=${after.join(',')}` : ''}`,
    );
    if (!res.ok) throw new Error(String(res.status));
    const p = (await res.json()) as Preview;
    if (p.issuedAtSale)
      return { rows: [], soldWith: p.issuedAtSale.humanId, revision: p.completionRevision };
    if (p.noRecipe)
      return {
        rows: [],
        soldWith: null,
        revision: p.completionRevision,
        noRecipe: { productId: p.productId ?? null },
      };
    const covered = p.checkpoints === undefined ? null : checkpointsSchema.parse(p.checkpoints);
    const row = (r: PreviewRow, qty: number) => ({
      ...r,
      expected: qty,
      actual: qty,
      warehouseId: p.warehouseId ?? null,
    });
    const merged = mergeConsumptionRows(
      p.accruals.map((a) => row(a, a.qtyConsumption)),
      p.defaults.map((d) => row(d, d.qtyPerUnit)),
    ).map((r) => ({ ...r, checkpoint: covered?.[r.itemId] }));
    return { rows: merged, soldWith: null, revision: p.completionRevision, sold: p.sold };
  }

  let gen = 0;
  function load(ms: ConfirmMember[]) {
    const token = ++gen;
    loading = true;
    loadError = false;
    err = null;
    refused = null;
    void (async () => {
      try {
        const loaded = await Promise.all(
          ms.map(async (mb, i) => ({
            mb,
            ...(await loadRows(
              mb.bookingId,
              ms.slice(0, i).map((before) => before.bookingId),
            )),
          })),
        );
        if (token !== gen) return;
        revisions = Object.fromEntries(loaded.map((l) => [l.mb.bookingId, l.revision]));
        stale = false;
        rows = loaded.flatMap((l) => l.rows.map((r) => ({ ...r, bookingId: l.mb.bookingId })));
        soldWith = Object.fromEntries(
          loaded.flatMap((l) => (l.soldWith ? [[l.mb.bookingId, l.soldWith]] : [])),
        );
        noRecipe = Object.fromEntries(
          loaded.flatMap((l) => (l.noRecipe ? [[l.mb.bookingId, l.noRecipe.productId]] : [])),
        );
        sold = Object.fromEntries(
          loaded.flatMap((l) => (l.sold ? [[l.mb.bookingId, l.sold]] : [])),
        );
      } catch {
        if (token !== gen) return;
        rows = [];
        soldWith = {};
        noRecipe = {};
        sold = {};
        revisions = {};
        loadError = true;
      } finally {
        if (token === gen) loading = false;
      }
    })();
  }
  $effect(() => {
    const id = bookingId;
    if (!id) {
      ++gen;
      rows = [];
      soldWith = {};
      noRecipe = {};
      sold = {};
      revisions = {};
      err = null;
      loadError = false;
      stale = false;
      return;
    }
    // Snapshot: `members` is re-derived from props on every parent render, and
    // only the open/close transition (`bookingId`) should re-trigger the reads.
    load(untrack(() => members));
  });

  const unitOf = (r: ConsumptionRow) => r.consumptionUom ?? r.uom;
  const maxOf = (r: ConsumptionRow) =>
    r.diagramEnabled
      ? gaugeMax({
          uom: r.uom,
          unitsPerStockUom: r.unitsPerStockUom,
          subunitsPerStockUom: r.subunitsPerStockUom,
        })
      : 0;

  /** One service's stock warning, a shortage in the unit the row is edited in. */
  function warningText(w: NonNullable<CompleteResult['stockWarnings']>[number]): string {
    const title = members.find((mb) => mb.bookingId === w.bookingId)?.title;
    let text = w.items ? shortageItemsText(w.items) : w.message;
    if (w.items && w.draft)
      text = w.items
        .map((i) =>
          m.sched_complete_service_short_item({
            item: i.itemName,
            needed: shortageQty(i.needed),
            left: shortageQty(i.left),
            unit: i.unit,
          }),
        )
        .join(' ');
    return title ? `${title}: ${text}` : text;
  }

  async function confirm() {
    const [first] = members;
    if (!first || busy || loading || loadError || stale) return;
    busy = true;
    err = null;
    refused = null;
    try {
      const services = members.map(({ bookingId: id }) => {
        const expectedCheckpointItems = rows
          .filter((row) => row.bookingId === id && row.checkpoint && row.actual > 0)
          .map((row) => row.itemId);
        return {
          bookingId: id,
          completionRevision: revisions[id] ?? null,
          lines: completionLinesFor(rows, id),
          ...(expectedCheckpointItems.length ? { expectedCheckpointItems } : {}),
        };
      });
      const { bookingId: _id, ...alone } = services[0]!;
      const res = await fetcher(`${apiBase}/${first.bookingId}/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(services.length > 1 ? { services } : alone),
      });
      if (res.status === 409) {
        const body = (await res.json().catch(() => null)) as CompleteRefusal | null;
        refused = members.find((mb) => mb.bookingId === body?.bookingId) ?? null;
        if (body?.error === 'completion_stale') {
          // Never re-send under a newer revision: the person reloads and confirms again.
          stale = true;
          return;
        }
        if (body && refused) {
          const why =
            body.error === 'invalid_transition'
              ? m.sched_complete_service_closed()
              : (body.message ?? m.common_error());
          err = `${why} ${m.sched_complete_nothing_done()}`;
          return;
        }
      }
      if (!res.ok) throw new Error(String(res.status));
      const result = (await res.json()) as CompleteResult;
      if (result.stockWarning && result.stockWarnings)
        result.stockWarning.message = result.stockWarnings.map(warningText).join(' ');
      // Host first, close second: the host's handler still needs to know WHICH
      // booking completed (it reads the same state that drives `bookingId`),
      // and closing on refreshed data beats a flash of the stale calendar.
      await oncompleted(result);
      onclose();
    } catch (e) {
      err = e instanceof Error ? e.message : 'error';
    } finally {
      busy = false;
    }
  }
</script>

{#snippet body()}
  <div class="body">
    {#if loading}
      <div class="center"><Spinner /></div>
    {:else if loadError}
      <div class="acts">
        <p class="t-caption bad" role="status">{m.common_error()}</p>
        <Button size="sm" variant="ghost" onclick={() => load(members)}>{m.common_retry()}</Button>
      </div>
    {:else if rows.length === 0 && !anySold && !anyNoRecipe}
      <p class="t-caption">{m.sched_complete_no_defaults()}</p>
    {:else}
      {#if rows.length > 0}<p class="t-caption">{m.sched_complete_hint()}</p>{/if}
      {#each members as mb (mb.bookingId)}
        {@const memberRows = rows.filter((r) => r.bookingId === mb.bookingId)}
        {@const memberSold = sold[mb.bookingId]}
        {#if soldWith[mb.bookingId]}
          {#if members.length > 1 && mb.title}
            <p class="t-label member-heading">{mb.title}</p>
          {/if}
          <p class="t-caption">
            {m.sched_complete_issued_at_sale({ sale: soldWith[mb.bookingId] })}
          </p>
        {:else if memberRows.length > 0}
          <!-- A single-member dialog has no caption: the heading would just
               repeat the dialog's own title. -->
          {#if members.length > 1 && mb.title}
            <p class="t-label member-heading">{mb.title}</p>
          {/if}
          {#if memberSold}
            <p class="t-caption">{m.sched_complete_sold({ qty: memberSold.units })}</p>
          {/if}
          {#each memberRows as r (r.itemId)}
            {@const gMax = maxOf(r)}
            {@const used = memberSold?.usedElsewhere[r.itemId]}
            <div class="line">
              <div class="line-text">
                <span class="line-name">{r.itemName}</span>
                <span class="t-caption"
                  >{m.sched_complete_expected({ qty: r.expected, unit: unitOf(r) })}</span
                >
                {#if used}
                  <span class="t-caption"
                    >{m.sched_complete_sold_used({ qty: used, unit: unitOf(r) })}</span
                  >
                {/if}
                {@render rowNote?.(r, rows)}
              </div>
              {#if r.checkpoint}
                <CheckpointNote
                  countedAt={r.checkpoint.countedAt}
                  timeZone={r.checkpoint.timeZone}
                  item={r.itemName}
                  count={r.checkpoint.humanId}
                />
              {:else}
                <div class="line-qty">
                  {#if gMax > 0}
                    <ConsumptionGauge
                      max={gMax}
                      unit={unitOf(r)}
                      bind:value={() => r.actual, (v) => (r.actual = v)}
                    />
                  {:else}
                    <NumberInput
                      presentation="bare"
                      class="qty"
                      min={0}
                      step="any"
                      ariaLabel={r.itemName}
                      binding="controlled"
                      nativeValue={r.actual}
                      oninput={(e) => (r.actual = Number(e.currentTarget.value) || 0)}
                    />
                    <span class="t-caption">{unitOf(r)}</span>
                  {/if}
                  <Button
                    size="sm"
                    variant="ghost"
                    class="reset-btn"
                    title={m.sched_complete_reset()}
                    aria-label={m.sched_complete_reset()}
                    disabled={r.actual === r.expected}
                    onclick={() => (r.actual = r.expected)}
                  >
                    <RotateCcw size={iconSizes.sm} />
                  </Button>
                </div>
              {/if}
            </div>
          {/each}
        {:else if mb.bookingId in noRecipe}
          {@const productId = noRecipe[mb.bookingId]}
          <p class="t-caption" role="status">
            {mb.title
              ? m.sched_complete_no_recipe({ service: mb.title })
              : m.sched_complete_no_defaults()}
            {#if productId}
              <Link
                href={`/pos/catalog/${encodeURIComponent(productId)}/edit`}
                text={m.sched_complete_add_recipe()}
              />
            {/if}
          </p>
        {/if}
      {/each}
    {/if}
    {#if stale}
      <div class="acts">
        <p class="t-caption bad" role="alert">
          {#if refused?.title}{refused.title}:{/if}
          {m.sched_complete_stale()}
        </p>
        <Button size="sm" variant="ghost" onclick={() => load(members)}>{m.common_retry()}</Button>
      </div>
    {/if}
    {#if err}
      <p class="t-caption bad" role="alert">
        {#if refused?.title}{refused.title}:{/if}
        {err}
      </p>
    {/if}
  </div>
{/snippet}

{#snippet footer()}
  <div class="acts">
    <Button disabled={busy || loading || loadError || stale} loading={busy} onclick={confirm}>
      {rows.some((row) => !row.checkpoint) ? m.sched_complete_confirm() : m.sched_mark_complete()}
    </Button>
    {#if !frame}
      <Button class="complete-cancel" variant="ghost" disabled={busy} onclick={onclose}
        >{m.sched_cancel()}</Button
      >
    {/if}
  </div>
{/snippet}

{#if frame}
  {@render frame({ body, footer })}
{:else}
  <!-- `md`, like the modal this replaced: a gauge row needs the width. -->
  <Dialog
    open={bookingId !== null}
    title={m.sched_complete_title()}
    initialFocus=".complete-cancel"
    {onclose}
    children={body}
    {footer}
  />
{/if}

<style>
  .body {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .center {
    display: flex;
    justify-content: center;
    padding: var(--space-4);
  }
  .member-heading {
    color: var(--color-text-secondary);
  }
  .line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-3);
  }
  /* Wraps under the name as one unit where the form is narrow. */
  .line-qty {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .line-text {
    display: flex;
    flex-direction: column;
    min-width: 8rem;
    flex: 1;
  }
  .line-name {
    font-size: var(--font-size-body);
    color: var(--color-text-primary);
  }
  .line :global(.reset-btn) {
    color: var(--color-text-tertiary);
  }
  .line :global(.qty) {
    width: 6rem;
    height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    font-size: var(--font-size-body);
  }
  .acts {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .bad {
    color: var(--color-danger-fg);
  }
</style>
