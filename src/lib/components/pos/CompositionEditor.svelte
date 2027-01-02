<script module lang="ts">
  /** One cached fetch result per catalog entry, keyed by productId — survives
   *  a transient unmount/remount of THIS component. DataTable's row
   *  virtualizer re-windows on every `flatItems.length` change (any row's
   *  expand/collapse, including a sibling's), which can briefly drop and
   *  re-add an already-open row's `expandedContent` block; without this
   *  cache that replayed the loading spinner and a redundant fetch for a row
   *  whose composition was already loaded (bug: expanding row B "reloaded"
   *  already-open row A). */
  type CompositionCacheEntry = {
    serviceRows: { childProductId: string; qty: number }[];
    consumptionRows: { itemId: string; qtyPerUnit: number; note: string | null }[];
    validity: string;
  };
  // TODO(handoff): module-scoped for the page's lifetime, invalidated only by
  // this editor's own writes. A composition changed by another tab/user
  // while this one never reloads the page would show stale cached rows until
  // a full reload — see proposals/2026-10-12-hub-catalog-composition-cache-staleness.md.
  const compositionCache = new Map<string, CompositionCacheEntry>();
</script>

<script lang="ts">
  /**
   * ONE composition list per catalog entry (spec 2026-10-10 catalog-service-
   * unification, Slice 2): "the catalog is a recipe book". A service is
   * composed of products and/or services; a product of products only.
   *
   * The editor picks the write path by child kind:
   *   service child → fin_product_components (PUT replace-set,
   *                   `/api/pos/sellables/[id]/components`) + the package
   *                   validity window
   *   product child → stk_consumption, the recipe (PATCH replace-set,
   *                   `/api/pos/sellables/[id]` `consumption`) — for a service
   *                   AND a product parent (meta spec 024: one stock path)
   * A product child is a stock item: what a sale or procedure consumes.
   */
  import { Trash2, ListFilter } from 'lucide-svelte';
  import {
    Badge,
    Button,
    Input,
    Picker,
    Spinner,
    iconSizes,
    type PickerColumn,
  } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { formatMoney } from '$lib/utils/format';
  import { toastError } from '$lib/state/ui/toast.svelte';
  import {
    acceptsQty,
    candidatesFor,
    writePathFor,
    type Candidate,
    type Kind,
  } from './composition';

  interface Sellable {
    productId: string;
    code: string;
    name: string;
    unitPrice: number | null;
    kind: 'product' | 'service' | 'bundle';
    active: boolean;
  }
  interface StockItem {
    id: string;
    code: string;
    name: string;
    uom: string;
  }
  interface Props {
    /** The entry being composed. */
    sellable: Pick<Sellable, 'productId' | 'kind'>;
    /** The whole catalog — service candidates. */
    sellables: Sellable[];
    /** Non-archived stock items — product candidates. */
    stockItems: StockItem[];
    stockEnabled: boolean;
    canEdit: boolean;
    onChanged: () => void;
  }

  let { sellable, sellables, stockItems, stockEnabled, canEdit, onChanged }: Props = $props();

  const parentKind = $derived<Kind>(sellable.kind === 'product' ? 'product' : 'service');

  /** One row of the list, whichever table it came from. */
  type Row = {
    id: string;
    kind: Kind;
    name: string;
    detail: string;
    qty: number;
    /** Storage handle: product id (service child), item id (consumption). */
    ref: string;
  };

  // svelte-ignore state_referenced_locally -- one-time seed from the module cache below
  const cacheHit = compositionCache.get(sellable.productId);
  let serviceRows = $state<{ childProductId: string; qty: number }[]>(cacheHit?.serviceRows ?? []);
  let consumptionRows = $state<{ itemId: string; qtyPerUnit: number; note: string | null }[]>(
    cacheHit?.consumptionRows ?? [],
  );
  let validity = $state(cacheHit?.validity ?? '');
  /** The validity the server has: what a refused change goes back to. */
  let storedValidity = cacheHit?.validity ?? '';
  let loading = $state(!cacheHit);
  // Writes queue instead of blocking: every edit lands, in order, and only the
  // rows still saving show a spinner.
  let saving = $state<string[]>([]);
  let queue: Promise<void> = Promise.resolve();
  let pickerOpen = $state(false);
  // Each save replaces a whole list, so a list that was not read cannot be written.
  let unread = $state<Record<'package' | 'consumption', boolean>>({
    package: false,
    consumption: false,
  });
  const loadFailed = $derived(unread.package || unread.consumption);
  let attempt = $state(0);

  const productById = $derived(new Map(sellables.map((s) => [s.productId, s])));
  const itemById = $derived(new Map(stockItems.map((i) => [i.id, i])));

  const rows = $derived.by<Row[]>(() => {
    const out: Row[] = [];
    for (const r of serviceRows) {
      const p = productById.get(r.childProductId);
      out.push({
        id: `p:${r.childProductId}`,
        kind: 'service',
        name: p?.name ?? r.childProductId,
        detail: p?.unitPrice != null ? formatMoney(p.unitPrice) : '',
        qty: r.qty,
        ref: r.childProductId,
      });
    }
    for (const r of consumptionRows) {
      const i = itemById.get(r.itemId);
      out.push({
        id: `i:${r.itemId}`,
        kind: 'product',
        name: i?.name ?? r.itemId,
        detail: i?.uom ?? '',
        qty: r.qtyPerUnit,
        ref: r.itemId,
      });
    }
    return out;
  });
  const picked = $derived(new Set(rows.map((r) => r.id)));
  const hasServiceChild = $derived(serviceRows.length > 0);

  const candidates = $derived(
    candidatesFor({ productId: sellable.productId, kind: parentKind }, sellables, stockItems, {
      stockEnabled,
      formatMoney,
    }).filter((c) => !unread[writePathFor(c.kind)]),
  );

  const kindLabel = (k: Kind) =>
    k === 'product' ? m.pos_catalog_kind_product() : m.pos_catalog_kind_service();
  const kindTone = (k: Kind) => (k === 'product' ? 'accent' : 'info');

  const pickerColumns: PickerColumn<Candidate>[] = [
    { key: 'kind', label: m.pos_catalog_col_kind(), value: (c) => kindLabel(c.kind), priority: 5 },
    {
      key: 'code',
      label: m.stock_col_code(),
      value: (c) => c.code,
      searchable: true,
      priority: 10,
    },
    {
      key: 'name',
      label: m.stock_col_name(),
      value: (c) => c.name,
      emphasis: 'primary',
      searchable: true,
      priority: 20,
    },
    {
      key: 'detail',
      label: m.pos_sell_price(),
      value: (c) => c.detail,
      align: 'right',
      priority: 30,
    },
  ];

  $effect(() => {
    const id = sellable.productId;
    const kind = parentKind;
    void attempt;
    let superseded = false;
    const hit = compositionCache.get(id);
    if (hit) {
      // Already loaded (by this instance or a prior one for the same row) —
      // seed from cache instead of flashing the spinner and re-fetching.
      serviceRows = hit.serviceRows;
      consumptionRows = hit.consumptionRows;
      validity = storedValidity = hit.validity;
      unread = { package: false, consumption: false };
      loading = false;
      return;
    }
    loading = true;
    /** The reply's JSON, or null when the read failed. */
    const read = async (url: string) => {
      try {
        const res = await fetch(url);
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };
    void (async () => {
      const [pkg, recipe] = await Promise.all([
        kind === 'service'
          ? read(`/api/pos/sellables/${id}/components`)
          : { components: [], packageValidityDays: null },
        stockEnabled ? read(`/api/stock/consumption?finProductId=${id}`) : [],
      ]);
      if (superseded) return;
      const cons = Array.isArray(recipe) ? recipe : null;
      serviceRows = (pkg?.components ?? []).map(
        (c: { childProductId: string; qty: number | string }) => ({
          childProductId: c.childProductId,
          qty: Number(c.qty),
        }),
      );
      validity = storedValidity =
        pkg?.packageValidityDays == null ? '' : String(pkg.packageValidityDays);
      consumptionRows = (cons ?? []).map(
        (c: { itemId: string; qtyPerUnit: number | string; note?: string | null }) => ({
          itemId: c.itemId,
          qtyPerUnit: Number(c.qtyPerUnit),
          note: c.note ?? null,
        }),
      );
      unread = { package: !Array.isArray(pkg?.components), consumption: cons === null };
      loading = false;
    })();
    return () => {
      superseded = true;
    };
  });

  // Keep the cache in sync with settled state — covers both the fetch above
  // and every write below (add/setQty/remove/saveValidity all mutate these
  // $state vars directly). Guarded on `!loading` so the pre-fetch empty
  // defaults never overwrite a real cached entry, and on a failed read so the
  // next expand tries again.
  $effect(() => {
    if (loading || loadFailed) return;
    compositionCache.set(sellable.productId, {
      serviceRows,
      consumptionRows,
      validity,
    });
  });

  async function failed(res: Response): Promise<void> {
    const d = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    toastError(
      d.code === 'component_cycle'
        ? m.pos_recipe_cycle()
        : d.code === 'package_service_consumption'
          ? m.pos_catalog_package_consumption_blocked()
          : d.code === 'bundle_nested'
            ? m.pos_catalog_bundle_nested()
            : (d.error ?? m.data_table_save_failed()),
    );
  }

  // ── Writes: each one replaces or edits exactly the table the row lives in ──
  async function writeServices(next: typeof serviceRows, days?: number | null) {
    const previous = serviceRows;
    serviceRows = next;
    const restore = () => {
      serviceRows = previous;
      // A newer number typed meanwhile has its own save queued.
      if (days !== undefined && validityDays() === days) validity = storedValidity;
    };
    let res: Response;
    try {
      res = await fetch(`/api/pos/sellables/${sellable.productId}/components`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          components: next.map((r, i) => ({ ...r, lineNo: i })),
          ...(days !== undefined ? { packageValidityDays: days } : {}),
        }),
      });
    } catch (error) {
      restore();
      throw error;
    }
    if (!res.ok) {
      restore();
      return failed(res);
    }
    serviceRows = next;
    if (days !== undefined) storedValidity = days === null ? '' : String(days);
    onChanged();
  }
  async function writeConsumption(next: typeof consumptionRows) {
    const previous = consumptionRows;
    consumptionRows = next;
    let res: Response;
    try {
      res = await fetch(`/api/pos/sellables/${sellable.productId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ consumption: next }),
      });
    } catch (error) {
      consumptionRows = previous;
      throw error;
    }
    if (!res.ok) {
      consumptionRows = previous;
      return failed(res);
    }
    consumptionRows = next;
    onChanged();
  }
  /** Each write runs after the previous one settles and reads the rows as that
   *  one left them, so quick edits on several rows all reach the server. */
  function run(rowId: string, work: () => Promise<void>): Promise<void> {
    saving = [...saving, rowId];
    queue = queue
      .then(work)
      .catch(() => toastError(m.data_table_save_failed()))
      .finally(() => {
        const i = saving.indexOf(rowId);
        if (i >= 0) saving = saving.toSpliced(i, 1);
      });
    return queue;
  }

  function add(c: Candidate) {
    if (picked.has(c.id)) return;
    void run(c.id, async () => {
      switch (writePathFor(c.kind)) {
        case 'package':
          return writeServices([...serviceRows, { childProductId: c.ref, qty: 1 }]);
        case 'consumption':
          return writeConsumption([
            ...consumptionRows,
            { itemId: c.ref, qtyPerUnit: 1, note: null },
          ]);
      }
    });
  }

  function setQty(row: Row, input: HTMLInputElement) {
    const n = Number(input.value);
    if (n === row.qty) return;
    // A refused value must not stay on screen looking saved.
    if (!acceptsQty(row.kind, n)) {
      input.value = String(row.qty);
      return;
    }
    void run(row.id, async () => {
      switch (writePathFor(row.kind)) {
        case 'package':
          return writeServices(
            serviceRows.map((r) => (r.childProductId === row.ref ? { ...r, qty: n } : r)),
          );
        case 'consumption':
          return writeConsumption(
            consumptionRows.map((r) => (r.itemId === row.ref ? { ...r, qtyPerUnit: n } : r)),
          );
      }
    });
  }

  function remove(row: Row) {
    void run(row.id, async () => {
      switch (writePathFor(row.kind)) {
        case 'package':
          return writeServices(serviceRows.filter((r) => r.childProductId !== row.ref));
        case 'consumption':
          return writeConsumption(consumptionRows.filter((r) => r.itemId !== row.ref));
      }
    });
  }

  function validityDays(): number | null {
    const days = Math.floor(Number(String(validity ?? '').trim()));
    return days > 0 ? days : null;
  }
  function saveValidity() {
    const days = validityDays();
    void run('validity', () => writeServices(serviceRows, days));
  }
</script>

<div class="comp">
  <p class="t-caption head">
    {m.pos_comp_title()}
    {#if hasServiceChild}<Badge variant="semantic" value="brand" size="sm"
        >{m.pos_catalog_kind_bundle()}</Badge
      >{/if}
  </p>

  {#if loading}
    <Spinner />
  {:else}
    {#if loadFailed}
      <div class="add" role="alert">
        <p class="t-caption">{m.pos_comp_load_failed()}</p>
        <Button variant="outline" size="sm" onclick={() => (attempt += 1)}>
          {m.common_retry()}
        </Button>
      </div>
    {/if}
    {#if rows.length === 0 && !loadFailed}
      <p class="t-caption dim">
        {parentKind === 'product' ? m.pos_comp_empty_product() : m.pos_comp_empty_service()}
      </p>
    {:else if rows.length}
      <ul class="rows">
        {#each rows as r (r.id)}
          <li class="row">
            <Badge variant="semantic" value={kindTone(r.kind)} size="sm">{kindLabel(r.kind)}</Badge>
            <Input
              size="sm"
              class="w-20"
              type="number"
              min="0"
              step="any"
              aria-label={m.pos_catalog_qty_per_unit()}
              value={String(r.qty)}
              disabled={!canEdit}
              onchange={(e: Event) => setQty(r, e.currentTarget as HTMLInputElement)}
            />
            <span class="t-caption unit"
              >{r.kind === 'service' ? m.pos_pkg_sessions_per() : r.detail}</span
            >
            <span class="name">{r.name}</span>
            {#if r.kind === 'service' && r.detail}<span class="t-caption dim">{r.detail}</span>{/if}
            {#if canEdit}
              <Button
                variant="ghost"
                size="sm"
                aria-label={m.common_remove()}
                loading={saving.includes(r.id)}
                onclick={() => remove(r)}
              >
                <Trash2 size={iconSizes.xs} />
              </Button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if canEdit}
      <div class="add">
        <Button
          variant="outline"
          size="sm"
          disabled={loadFailed && candidates.length === 0}
          onclick={() => (pickerOpen = true)}
        >
          <ListFilter size={iconSizes.sm} aria-hidden="true" />
          <span>{m.pos_comp_add()}</span>
        </Button>
        {#if hasServiceChild}
          <label class="fld t-caption">
            {m.pos_pkg_validity()}
            <Input
              size="sm"
              ariaLabel={m.pos_pkg_validity()}
              class="w-24"
              type="number"
              min="1"
              step="1"
              placeholder={m.pos_pkg_validity_none()}
              bind:value={validity}
              onchange={saveValidity}
            />
          </label>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<Picker
  bind:open={pickerOpen}
  title={m.pos_comp_add()}
  subtitle={parentKind === 'product' ? m.pos_comp_empty_product() : m.pos_comp_empty_service()}
  columns={pickerColumns}
  rows={candidates}
  getRowId={(c) => c.id}
  onPick={add}
  selectionMode="multiple"
  duplicatePolicy="prevent"
  pickedIds={picked}
  storageKey="pos-composition"
/>

<style>
  .comp {
    padding: var(--space-2) var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--color-text-tertiary);
  }
  .dim {
    color: var(--color-text-tertiary);
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .unit {
    color: var(--color-text-secondary);
    white-space: nowrap;
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .add {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .fld {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    color: var(--color-text-secondary);
  }
</style>
