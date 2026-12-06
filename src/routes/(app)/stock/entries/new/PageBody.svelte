<script lang="ts">
  import { isEffectCurrent, type EffectLease } from '$lib/assistant/effect-lease';
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import { page } from '$app/state';
  import { goto } from '$lib/navigation';
  import * as m from '$lib/paraglide/messages';
  import {
    ArrowLeftRight,
    ArrowRightLeft,
    Check,
    PackageMinus,
    PackagePlus,
    Pencil,
    Plus,
    Trash2,
    TriangleAlert,
  } from 'lucide-svelte';
  import {
    iconSizes,
    PageHeader,
    Button,
    Combobox,
    NumberInput,
    SegmentedControl,
    PickerCombobox,
    type PickerColumn,
  } from '$lib/components/ui';
  import { appLocale, formatMoney, formatNumber } from '$lib/utils/format';
  import {
    AttachmentButton,
    AttachmentPreviewSwitch,
    AttachmentTile,
  } from '$lib/components/attachments';
  import { attachmentPreview } from '$lib/attachments/preview-mode.svelte';
  import { uploadAttachment } from '$lib/attachments/upload';
  import { toastError } from '$lib/state/ui/toast.svelte';
  import PartyPicker from '$lib/components/crm/PartyPicker.svelte';
  import StockItemPicker from '$lib/components/stock/StockItemPicker.svelte';
  import type { StockItemOption } from '$lib/components/stock/StockItemCreateForm.svelte';
  import { partyPickerSearchParams, type PartyOption } from '$lib/components/crm/party-picker';
  import { registerForm } from '$lib/assistant/forms';
  import { fuzzyFind } from '$lib/assistant/fuzzy';
  import { STOCK_ENTRY_FORM } from '$lib/assistant/catalog';
  import {
    ENTRY_TYPES,
    splitExchangeValue,
    validateExchange,
    type EntryType,
  } from '$lib/stock/entry-legs';
  import {
    exchangeErrorText,
    stockRefusal,
    type StockRefusal,
  } from '$lib/components/stock/exchange';
  import { entryTypeLabel } from '$lib/components/stock/entry-type-label';
  import {
    autofillPartyId,
    binKey,
    convertRates,
    costPlausibility,
    mergePickedLine,
    previewStockChange,
    unitRate,
    type EntryLine,
    type RateMode,
  } from './entry-lines';

  type PageData = Granted<LoadedPageData['stock']>;
  let { data }: { data: PageData } = $props();
  /** Line qty / rate are kept as text; a NumberInput binds the number ('' ↔ null). */
  const textNumber = (text: string) => (text === '' ? null : Number(text));
  const numberText = (value: number | null) => (value === null ? '' : String(value));
  const uid = $props.id();

  function isEntryType(v: string | null): v is EntryType {
    return v != null && (ENTRY_TYPES as readonly string[]).includes(v);
  }

  // The movement kind comes from the action the user picked on /stock/entries
  // (?type=...). A deep link without a valid type gets the chooser fallback.
  const urlType = $derived(page.url.searchParams.get('type'));
  const type = $derived(isEntryType(urlType) ? urlType : null);

  let partyId = $state<string | null>(null);
  let partyPicker = $state<ReturnType<typeof PartyPicker>>();
  let note = $state('');
  // Owner ask 2026-10-10: the item's standing supplier fills the counterparty
  // picker ONCE, so changing it afterwards always sticks. Flips on the first
  // item added AND on the first party the user picks themselves — whichever
  // comes first (a clear only happens after a pick, so it is covered too).
  let providerAutofilled = $state(false);
  let providerSelectionVersion = 0;

  // Receipt-only: the "Provider invoice" picker (spec 2026-09-28 Bundle D) —
  // links the entry to a `fin_purchases` row so /stock/entries can show a
  // Document link and /finances/purchases/[id] can list this receipt back.
  // Optional: a receipt with no purchase picked keeps its supplier invoice as
  // a plain attachment, same as before.
  type PurchaseOption = PageData['purchases'][number];
  let purchaseId = $state('');
  const purchaseLabel = (p: PurchaseOption) =>
    p.serie && p.numero
      ? `${p.serie}-${p.numero} · ${p.supplierName ?? '—'} · ${formatMoney(p.total, p.currency ?? 'PEN')}`
      : `${p.providerRef ?? p.id.slice(0, 8)} · ${p.supplierName ?? '—'} · ${formatMoney(p.total, p.currency ?? 'PEN')}`;
  const purchaseColumns: PickerColumn<PurchaseOption>[] = [
    {
      key: 'serie',
      label: m.fin_purchases_col_doc(),
      value: (p) =>
        p.serie && p.numero ? `${p.serie}-${p.numero}` : (p.providerRef ?? p.id.slice(0, 8)),
      emphasis: 'primary',
      searchable: true,
    },
    {
      key: 'supplierName',
      label: m.fin_purchases_col_supplier(),
      value: (p) => p.supplierName ?? '—',
      searchable: true,
    },
    {
      key: 'total',
      label: m.fin_purchases_col_total(),
      align: 'right',
      value: (p) => formatMoney(p.total, p.currency ?? 'PEN'),
    },
  ];

  let lines = $state<EntryLine[]>([]);
  let pickerOpen = $state(false);
  let createdItems = $state<StockItemOption[]>([]);
  // Row index to flash+scroll-into-view after a duplicate pick merges into
  // an existing line, so the qty bump isn't invisible.
  let flashIndex = $state<number | null>(null);
  let rowEls = $state<(HTMLTableRowElement | null)[]>([]);

  $effect(() => {
    const idx = flashIndex;
    if (idx == null) return;
    rowEls[idx]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const timer = setTimeout(() => {
      flashIndex = null;
    }, 900);
    return () => clearTimeout(timer);
  });

  const needsFrom = $derived(type === 'issue' || type === 'transfer' || type === 'adjustment');
  const needsTo = $derived(type === 'receipt' || type === 'transfer' || type === 'adjustment');
  // Canje (spec 142): lines live in two sections — "Entregas" (out, from a
  // warehouse) and "Recibes" (in, to a warehouse). Costs are never typed.
  const isExchange = $derived(type === 'exchange');
  type Side = 'out' | 'in';
  let pickSide = $state<Side>('out');
  const sideOf = (l: EntryLine): Side => l.side ?? 'out';
  // A receipt always needs a rate. An adjustment only needs one on the
  // found-stock side (`toWarehouseId` set) — that's the positive delta the
  // server values at this rate (stock.logic.ts `validateEntryLine`); a
  // write-off (`fromWarehouseId` set) consumes at the bin's existing rate.
  const needsRate = $derived(type === 'receipt' || type === 'adjustment');

  // Owner ask 2026-09-18: rates may be typed in USD (converted server-side at
  // the org's Finance FX rate) and either per unit or as the line total.
  type Currency = 'PEN' | 'USD';
  const CURRENCIES: Currency[] = ['PEN', 'USD'];
  let currency = $state<Currency>('PEN');
  const fxNeeded = $derived(currency !== data.fx.currency);
  const fxAvailable = $derived(
    !fxNeeded ||
      (currency === data.fx.base && data.fx.currency === data.fx.quote && !!data.fx.rate),
  );
  let rateMode = $state<RateMode>('unit');
  function setRateMode(next: string) {
    const to: RateMode = next === 'total' ? 'total' : 'unit';
    lines = convertRates(lines, rateMode, to);
    rateMode = to;
  }
  /** Spec 144: a receipt line whose unit cost is far from its bin's average (null = plausible).
   *  Only in the org currency — a USD cost is converted server-side. */
  function costWarning(l: EntryLine) {
    if (type !== 'receipt' || fxNeeded || l.rate === l.costConfirmed) return null;
    const unit = unitRate(l.rate, l.qty, rateMode);
    const avg = rateByBin.get(binKey(l.itemId, l.toWarehouseId));
    const p = costPlausibility(unit, avg);
    return p && unit != null && avg != null ? { ...p, unit, avg } : null;
  }
  /** "Es el total": what was typed per unit was the line total — divide it by the qty. */
  function lineIsTotal(i: number) {
    const unit = unitRate(lines[i].rate, lines[i].qty, 'total');
    if (unit != null) lines[i] = { ...lines[i], rate: String(unit), costConfirmed: String(unit) };
  }
  const lineColumns = $derived(3 + (needsRate ? 1 : 0) + (needsFrom ? 1 : 0) + (needsTo ? 1 : 0));
  function rateRequired(l: EntryLine): boolean {
    if (type === 'receipt') return true;
    if (type === 'adjustment') return l.toWarehouseId !== '';
    return false;
  }

  const availableItems = $derived([...createdItems, ...data.items]);
  const itemById = $derived(new Map(availableItems.map((item) => [item.id, item])));
  // `?warehouse=` (item page's per-warehouse "New entry") wins over the org default.
  const urlWarehouseId = $derived(page.url.searchParams.get('warehouse'));
  const defaultWarehouseId = $derived(
    data.warehouses.find((w) => w.id === urlWarehouseId)?.id ??
      data.warehouses.find((w) => w.isDefault)?.id ??
      data.warehouses[0]?.id ??
      '',
  );

  // On-hand snapshot for the per-line preview, keyed exactly like the
  // service's own bin key.
  const onHandByBin = $derived(
    new Map(data.bins.map((b) => [binKey(b.itemId, b.warehouseId), b.qty])),
  );
  const rateByBin = $derived(
    new Map(data.bins.map((b) => [binKey(b.itemId, b.warehouseId), b.rate])),
  );
  /** Today's estimate of the canje: outgoing lines at their bins' average, carried into the incoming lines. */
  const exchangePreview = $derived.by(() => {
    if (!isExchange) return null;
    const outs = lines.filter((l) => sideOf(l) === 'out');
    const ins = lines.filter((l) => sideOf(l) === 'in');
    const outRate = new Map(
      outs.map((l) => [l, rateByBin.get(binKey(l.itemId, l.fromWarehouseId)) ?? 0]),
    );
    const outValue = outs.reduce((sum, l) => sum + (Number(l.qty) || 0) * outRate.get(l)!, 0);
    const inRates = splitExchangeValue(
      outValue,
      ins.map((l) => ({ qty: Number(l.qty) || 0 })),
    );
    const rate = new Map<EntryLine, number>([
      ...outRate,
      ...ins.map((l, i) => [l, inRates[i]] as const),
    ]);
    return { outValue, rate, hasOut: outs.length > 0 };
  });
  const exchangeCode = $derived(
    isExchange
      ? validateExchange(
          lines.map((l) => ({
            itemId: l.itemId,
            fromWarehouseId: sideOf(l) === 'out' ? 'out' : null,
            toWarehouseId: sideOf(l) === 'in' ? 'in' : null,
          })),
          partyId,
        )
      : null,
  );
  const warehouseName = (id: string) => data.warehouses.find((w) => w.id === id)?.name ?? id;
  const fmtQty = (n: number) => n.toLocaleString(appLocale(), { maximumFractionDigits: 2 });

  function itemLabel(id: string): string {
    const it = itemById.get(id);
    return it ? `${it.code} — ${it.name}` : id;
  }

  type Item = StockItemOption;
  const pickedItemIds = $derived(
    new Set(lines.filter((l) => !isExchange || sideOf(l) === pickSide).map((l) => l.itemId)),
  );

  async function addItem(item: Item, lease?: EffectLease): Promise<EntryLine | undefined> {
    if (!isEffectCurrent(lease)) return;
    if (!itemById.has(item.id)) createdItems = [item, ...createdItems];
    if (isExchange) {
      // A canje line belongs to one side; a pick only merges into its own side.
      const side = pickSide;
      const others = lines.filter((l) => sideOf(l) !== side);
      const merged = mergePickedLine(
        lines.filter((l) => sideOf(l) === side),
        item.id,
        () => ({
          itemId: item.id,
          qty: '1',
          rate: '',
          side,
          fromWarehouseId: side === 'out' ? defaultWarehouseId : '',
          toWarehouseId: side === 'in' ? defaultWarehouseId : '',
        }),
      );
      lines = [...others, ...merged.lines];
      flashIndex = merged.mergedIndex == null ? null : others.length + merged.mergedIndex;
      return lines[flashIndex ?? lines.length - 1];
    }
    const { lines: next, mergedIndex } = mergePickedLine(lines, item.id, () => ({
      itemId: item.id,
      qty: '1',
      rate: '',
      // Adjustment must end up with exactly ONE side — leave both empty and
      // let the row's validity highlight steer the choice.
      fromWarehouseId: needsFrom && type !== 'adjustment' ? defaultWarehouseId : '',
      toWarehouseId: needsTo && type !== 'adjustment' ? defaultWarehouseId : '',
    }));
    lines = next;
    flashIndex = mergedIndex;
    // Capture the exact row before the lookup yields: another caller may add,
    // merge or remove rows while supplier autofill is in flight.
    const target = lines[mergedIndex ?? lines.length - 1];
    await autofillProvider(item, target, lease);
    return target;
  }
  /** One-shot provider autofill — see `autofillPartyId` for the rule. */
  async function autofillProvider(item: Item, target: EntryLine, lease?: EffectLease) {
    if (!isEffectCurrent(lease)) return;
    const selectionVersion = providerSelectionVersion;
    const entryType = type;
    const current = () =>
      isEffectCurrent(lease) &&
      selectionVersion === providerSelectionVersion &&
      entryType === type &&
      lines.includes(target);
    const supplierId = autofillPartyId({
      type,
      partyId,
      providerAutofilled,
      itemSupplierPartyId: item.defaultSupplierPartyId,
    });
    // Burn the one shot on the first item either way: the owner asked for it
    // to run once, not once-per-item-until-one-happens-to-have-a-supplier.
    providerAutofilled = true;
    if (!supplierId) return;
    try {
      const res = await fetch(`/api/crm/parties/${supplierId}`, { signal: lease?.signal });
      if (!current() || !res.ok) return;
      const supplier = (await res.json()) as PartyOption;
      if (!current()) return;
      // `pick` is synchronous: it updates the visible name and calls onPicked.
      partyPicker?.pick(supplier);
    } catch {
      // Optional supplier lookup is best-effort. Keep the added item and the
      // burned one-shot; a failed/aborted lookup never retries or changes party.
    }
  }

  function removeLine(i: number) {
    lines = lines.filter((_, idx) => idx !== i);
  }
  // Picker's remove verb (trash on a picked row) drops every line of that item
  // (on a canje, only on the side being picked).
  function unpickItem(item: Item) {
    lines = lines.filter((l) => l.itemId !== item.id || (isExchange && sideOf(l) !== pickSide));
  }
  function openPicker(side: Side) {
    pickSide = side;
    pickerOpen = true;
  }

  // ?item=<uuid> (from the item detail "New entry" action, spec Bundle C #2):
  // pre-add that one line. Guarded on `lines.length === 0` so it only fires
  // once — after addItem runs, lines is non-empty and this is a no-op.
  const preselectItemId = $derived(page.url.searchParams.get('item'));
  $effect(() => {
    const id = preselectItemId;
    if (!id || lines.length > 0) return;
    const item = itemById.get(id);
    if (item) addItem(item);
  });

  function lineValid(l: EntryLine): boolean {
    if (isExchange)
      return (
        l.itemId !== '' &&
        Number(l.qty) > 0 &&
        (sideOf(l) === 'out' ? l.fromWarehouseId : l.toWarehouseId) !== ''
      );
    return (
      l.itemId !== '' &&
      Number(l.qty) > 0 &&
      (!needsFrom || type === 'adjustment' || l.fromWarehouseId !== '') &&
      (!needsTo || type === 'adjustment' || l.toWarehouseId !== '') &&
      (type !== 'adjustment' || (l.fromWarehouseId !== '') !== (l.toWarehouseId !== '')) &&
      (!rateRequired(l) || l.rate !== '')
    );
  }
  const allValid = $derived(lines.length > 0 && lines.every(lineValid) && fxAvailable);

  const selectedPurchase = $derived(data.purchases.find((p) => p.id === purchaseId) ?? null);

  function payload() {
    const p = type === 'receipt' ? selectedPurchase : null;
    return {
      type,
      partyId,
      note: note || null,
      // A canje types no costs, so there is nothing to convert.
      currency: isExchange ? undefined : currency,
      lines: lines.map((l) => ({
        itemId: l.itemId,
        qty: Number(l.qty),
        rate: unitRate(l.rate, l.qty, rateMode),
        fromWarehouseId: l.fromWarehouseId || null,
        toWarehouseId: l.toWarehouseId || null,
      })),
      ...(p
        ? {
            metadata: {
              purchaseId: p.id,
              providerRef: p.serie && p.numero ? `${p.serie}-${p.numero}` : (p.providerRef ?? p.id),
            },
          }
        : {}),
    };
  }

  let busy = $state(false);
  let err = $state<string | null>(null);
  // Canje: a refused registration stays on the form (the draft it created is
  // kept and updated on the next save, so a retry never duplicates it).
  let draftId = $state<string | null>(null);
  let refusal = $state<StockRefusal | null>(null);
  function editRefused() {
    const i = lines.findIndex((l) => l.itemId === refusal?.itemId);
    refusal = null;
    rowEls[i === -1 ? 0 : i]?.querySelector('input')?.focus();
  }

  // Attachments (supplier invoice, delivery note…) are picked before the entry
  // exists and uploaded right after the draft row is created, so one Save is
  // enough. An upload failure never loses the entry — it is reported and the
  // detail page still offers the attach button.
  let files = $state<File[]>([]);
  const uploadedFiles = new WeakSet<File>();
  function stageFiles(picked: File[]) {
    files = [...files, ...picked];
  }
  function unstageFile(i: number) {
    files = files.filter((_, idx) => idx !== i);
  }
  async function createEntry(): Promise<{ id: string } | null> {
    const res = await fetch(draftId ? `/api/stock/entries/${draftId}` : '/api/stock/entries', {
      method: draftId ? 'PATCH' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload()),
    });
    if (!res.ok) {
      err = await errMessage(res);
      return null;
    }
    const entry = (await res.json()) as { id: string };
    draftId = isExchange ? entry.id : null;
    // A canje retry re-saves the same draft: upload only files not yet sent, so a
    // file staged after a refusal is not dropped and none is sent twice.
    for (const file of files) {
      if (uploadedFiles.has(file)) continue;
      try {
        await uploadAttachment(file, [{ objectType: 'stk_entry', objectId: entry.id }]);
        uploadedFiles.add(file);
      } catch (e) {
        toastError(
          m.attachments_upload_failed({ file: file.name }),
          e instanceof Error ? e.message : String(e),
        );
      }
    }
    return entry;
  }

  async function errMessage(res: Response): Promise<string> {
    try {
      const body = await res.json();
      return body?.message ?? m.stock_create_failed();
    } catch {
      return m.stock_create_failed();
    }
  }

  async function saveDraft() {
    busy = true;
    err = null;
    try {
      const entry = await createEntry();
      if (entry) await goto(`/stock/entries/${entry.id}`);
    } finally {
      busy = false;
    }
  }

  async function saveAndSubmit() {
    busy = true;
    err = null;
    refusal = null;
    try {
      const entry = await createEntry();
      if (!entry) return;
      const submitRes = await fetch(`/api/stock/entries/${entry.id}/submit`, { method: 'POST' });
      if (!submitRes.ok && isExchange) {
        refusal = stockRefusal(await submitRes.json().catch(() => null), 'exchange');
        return;
      }
      if (!submitRes.ok) {
        err = await errMessage(submitRes);
        // Draft was created even though submit failed — send them to it so the
        // error isn't a dead end.
        await goto(`/stock/entries/${entry.id}`);
        return;
      }
      await goto(`/stock/entries/${entry.id}`);
    } finally {
      busy = false;
    }
  }

  // ── Assistant fill tool ──────────────────────────────────────────────────
  // Entity fields arrive as free text; resolve them against what the page has
  // loaded (typo-tolerant, see $lib/assistant/fuzzy). `item` always appends a
  // line (lines have no "empty" state); qty / rate / warehouse land on that
  // line, else on the last one.
  $effect(() =>
    registerForm({
      def: STOCK_ENTRY_FORM,
      get: () => {
        const l = lines.at(-1);
        return {
          type,
          party: partyId,
          item: l?.itemId,
          qty: l?.qty,
          rate: l?.rate,
          currency,
          rateMode,
          warehouse: l?.toWarehouseId || l?.fromWarehouseId,
          note,
        };
      },
      set: async (v, ctx = { signal: new AbortController().signal }) => {
        if (!isEffectCurrent(ctx)) return { rejected: [] };
        const rejected: Array<{ key: string; reason: string }> = [];
        const notes: string[] = [];
        const rejectInput = (reason: string) => ({
          rejected: Object.keys(v).map((key) => ({ key, reason })),
        });
        if (v.currency !== undefined && v.currency !== 'PEN' && v.currency !== 'USD')
          return rejectInput('currency must be PEN or USD');
        if (v.rateMode !== undefined && v.rateMode !== 'unit' && v.rateMode !== 'total')
          return rejectInput('rateMode must be unit or total');
        if (v.qty != null && (typeof v.qty !== 'number' || !Number.isFinite(v.qty) || v.qty <= 0))
          return rejectInput('quantity must be a positive finite number');
        if (
          v.rate != null &&
          (typeof v.rate !== 'number' || !Number.isFinite(v.rate) || v.rate < 0)
        )
          return rejectInput('rate must be a nonnegative finite number');
        const inputCurrency = v.currency === undefined ? currency : v.currency;
        const inputRateMode: RateMode = v.rateMode === 'total' ? 'total' : 'unit';
        if (inputCurrency !== currency && lines.some((line) => line.rate !== ''))
          return rejectInput(
            'the draft already has costs; use a separate entry for another currency',
          );
        const monetaryFill = v.rate != null || v.currency !== undefined || v.rateMode !== undefined;
        if (
          monetaryFill &&
          inputCurrency !== data.fx.currency &&
          (inputCurrency !== data.fx.base ||
            data.fx.currency !== data.fx.quote ||
            data.fx.rate == null ||
            !Number.isFinite(data.fx.rate) ||
            data.fx.rate <= 0)
        )
          return rejectInput('no positive finite exchange rate is configured for this currency');
        // Currency is receipt-wide. Validate before any field/item mutation so
        // adding a line cannot reinterpret costs already typed on earlier rows.
        if (v.currency !== undefined) currency = inputCurrency;
        if (v.rateMode !== undefined) setRateMode(inputRateMode);
        const matched = (typed: string, label: string) => {
          if (typed.trim().toLowerCase() !== label.trim().toLowerCase())
            notes.push(`matched "${typed}" → "${label}"`);
        };
        if (isEntryType(String(v.type ?? '')) && v.type !== type) {
          await goto(`/stock/entries/new?type=${v.type}`, { replaceState: true });
          if (!isEffectCurrent(ctx)) return { rejected };
        }
        if (!type) return { rejected: [{ key: 'type', reason: 'pick an entry type first' }] };

        if (typeof v.note === 'string') note = v.note;

        if (typeof v.party === 'string' && v.party.trim()) {
          const res = await fetch(
            `/api/crm/parties?${partyPickerSearchParams(v.party, undefined, undefined, 'ruc')}`,
            ctx,
          );
          if (!isEffectCurrent(ctx)) return { rejected };
          const found = res.ok ? ((await res.json()) as PartyOption[]) : [];
          if (!isEffectCurrent(ctx)) return { rejected };
          const { match, candidates } = fuzzyFind(v.party, found, (p) => [
            p.name,
            p.docNumber,
            p.phone9,
          ]);
          if (match) {
            partyPicker?.pick(match);
            matched(v.party, match.name ?? '');
          } else
            rejected.push({
              key: 'party',
              reason: `no party matches "${v.party}"; did you mean: ${candidates.map((p) => p.name ?? p.docNumber ?? '—').join(', ') || 'none'}`,
            });
        }

        let line = lines.at(-1);
        let rowChanged = false;
        if (typeof v.item === 'string' && v.item.trim()) {
          const { match, candidates } = fuzzyFind(v.item, availableItems, (it) => [
            it.code,
            it.name,
          ]);
          if (match) {
            line = await addItem(match, ctx);
            if (!isEffectCurrent(ctx)) return { rejected };
            rowChanged = !!line && !lines.includes(line);
            if (rowChanged) line = undefined;
            matched(v.item, match.name);
          } else {
            // A failed new-item lookup must not redirect its amounts into the
            // last row that happened to be on screen.
            line = undefined;
            rejected.push({
              key: 'item',
              reason: `no stock item matches "${v.item}"; did you mean: ${candidates.map((it) => `${it.code} — ${it.name}`).join(', ') || 'none'}`,
            });
          }
        }

        // Supplier resolution can yield to a human currency/basis change. Keep
        // that choice; never land a late amount under another denomination.
        if (monetaryFill && currency !== inputCurrency) {
          for (const key of ['currency', 'rateMode', 'qty', 'rate'])
            if (v[key] !== undefined)
              rejected.push({
                key,
                reason:
                  'the draft currency changed while resolving the item; review and fill again',
              });
        } else if (v.rateMode !== undefined && rateMode !== inputRateMode) {
          rejected.push({
            key: 'rateMode',
            reason:
              'the displayed cost basis changed while resolving the item; the amount follows the current display',
          });
        }

        for (const key of ['qty', 'rate', 'warehouse'] as const) {
          if (v[key] == null) continue;
          if (rejected.some((field) => field.key === key)) continue;
          if (!line) {
            rejected.push({
              key,
              reason: rowChanged
                ? 'the selected item row changed while supplier lookup was pending; review it before filling'
                : 'add an item first',
            });
            continue;
          }
          if (key === 'warehouse') {
            const typed = String(v.warehouse);
            const { match: w, candidates } = fuzzyFind(typed, data.warehouses, (x) => [x.name]);
            if (!w) {
              rejected.push({
                key,
                reason: `no warehouse matches "${typed}"; did you mean: ${candidates.map((x) => x.name).join(', ') || 'none'}`,
              });
            } else {
              matched(typed, w.name);
              if (needsTo && type !== 'transfer') line.toWarehouseId = w.id;
              else line.fromWarehouseId = w.id;
            }
          } else if (key === 'qty') line.qty = String(v.qty);
          else {
            const qty = Number(line.qty);
            if (!Number.isFinite(qty) || qty <= 0) {
              rejected.push({ key, reason: 'add a positive quantity before filling cost' });
              continue;
            }
            const value = Number(v.rate);
            const displayed =
              inputRateMode === rateMode
                ? value
                : Math.round((rateMode === 'total' ? value * qty : value / qty) * 10_000) / 10_000;
            if (!Number.isFinite(displayed)) {
              rejected.push({
                key,
                reason: 'cost cannot be represented in the current displayed basis',
              });
              continue;
            }
            line.rate = String(displayed);
            notes.push(
              `cost filled in ${currency}; displayed ${rateMode === 'total' ? 'as a line total' : 'per unit'}`,
            );
          }
        }
        return { rejected, note: notes.join('; ') || undefined };
      },
    }),
  );

  const typeLabel = (t: EntryType) => entryTypeLabel(t) ?? t;
</script>

<svelte:head><title>{m.stock_new_entry_title()} — {m.nav_stock()}</title></svelte:head>

<div class="flex flex-col h-full min-h-0 flex-1 min-w-0">
  <PageHeader
    documentTitle={false}
    title={m.stock_new_entry_title()}
    subtitle={type ? typeLabel(type) : undefined}
  >
    {#snippet leading()}<ArrowLeftRight size={iconSizes.md} class="text-link shrink-0" />{/snippet}
  </PageHeader>

  <div class="flex-1 min-h-0 overflow-auto p-4">
    <div class="w-full max-w-2xl mx-auto flex flex-col gap-4">
      {#if !type}
        <!-- Deep-link fallback: no (or invalid) ?type= — offer the four kinds. -->
        <div class="card flex flex-col gap-3">
          <p class="t-caption">{m.stock_step_type_hint()}</p>
          <div class="type-grid" data-assist="stock_entry.type">
            {#each ENTRY_TYPES.filter((t) => t !== 'transfer' || data.warehouses.length > 1) as t (t)}
              <Button
                variant="ghost"
                class="type-btn"
                onclick={() => goto(`/stock/entries/new?type=${t}`, { replaceState: true })}
              >
                {typeLabel(t)}
              </Button>
            {/each}
          </div>
        </div>
      {:else}
        <div class="card flex flex-col gap-3">
          <div data-assist="stock_entry.party">
            <PartyPicker
              bind:this={partyPicker}
              bind:value={partyId}
              label={isExchange ? m.stock_exchange_party() : m.stock_field_party()}
              docLookup
              doc="ruc"
              onPicked={() => {
                providerAutofilled = true;
                providerSelectionVersion++;
              }}
            />
          </div>
          {#if type === 'receipt'}
            <PickerCombobox
              id="entry-purchase"
              label={m.stock_field_purchase()}
              items={data.purchases}
              itemToValue={(p) => p.id}
              itemToString={purchaseLabel}
              bind:value={purchaseId}
              placeholder={m.stock_field_purchase_placeholder()}
              pickerTitle={m.stock_field_purchase()}
              columns={purchaseColumns}
              storageKey="stock-entry-purchase"
            />
          {/if}
          <label class="fld">
            <span>{m.stock_field_note()}</span>
            <textarea class="inp" rows="2" bind:value={note}></textarea>
          </label>
        </div>

        <div class="card flex flex-col gap-3">
          <div class="flex items-center justify-between gap-2">
            <span class="card-h">{m.attachments_title()}</span>
            <AttachmentButton objectType="stk_entry" onpick={stageFiles} hint="tooltip" />
          </div>
          {#if files.length === 0}
            <p class="t-caption">{m.stock_attachments_staged_hint()}</p>
          {:else}
            <div class="staged-tools"><AttachmentPreviewSwitch /></div>
            <div class="staged-files" class:cards={attachmentPreview.mode === 'card'}>
              {#each files as f, i (f.name + f.size + i)}
                <AttachmentTile
                  name={f.name}
                  contentType={f.type}
                  sizeBytes={f.size}
                  meta={m.stock_attachments_pending()}
                  preview={attachmentPreview.mode}
                  thumb={() => URL.createObjectURL(f)}
                >
                  {#snippet actions()}
                    <Button variant="ghost" size="xs" onclick={() => unstageFile(i)}>
                      {m.common_remove()}
                    </Button>
                  {/snippet}
                </AttachmentTile>
              {/each}
            </div>
          {/if}
        </div>

        <div class="card flex flex-col gap-3">
          {#if isExchange}
            {#each [{ side: 'out' as const, title: m.stock_exchange_out(), Icon: PackageMinus }, { side: 'in' as const, title: m.stock_exchange_in(), Icon: PackagePlus }] as sec (sec.side)}
              <section class="xsec" aria-label={sec.title}>
                <span class="card-h xsec-h">
                  <sec.Icon size={iconSizes.md} aria-hidden="true" />
                  {sec.title}
                </span>
                {#if lines.some((l) => sideOf(l) === sec.side)}
                  {@render linesTable(sec.side)}
                {/if}
                <div>
                  <Button variant="ghost" size="sm" onclick={() => openPicker(sec.side)}>
                    <Plus size={iconSizes.sm} />
                    {m.stock_exchange_add()}
                  </Button>
                </div>
              </section>
            {/each}
            {#if exchangePreview?.hasOut}
              <div class="callout info" role="status">
                <ArrowRightLeft size={iconSizes.md} aria-hidden="true" />
                <div class="callout-body">
                  <span class="t-body tabular-nums">
                    {m.stock_exchange_preview({
                      out: formatMoney(exchangePreview.outValue),
                      in: formatMoney(exchangePreview.outValue),
                    })}
                  </span>
                  <span class="t-caption">
                    {exchangePreview.outValue === 0
                      ? m.stock_exchange_zero_hint()
                      : m.stock_exchange_preview_hint()}
                  </span>
                </div>
              </div>
            {/if}
            {#if lines.length > 0 && exchangeCode}
              <p class="t-caption">{exchangeErrorText(exchangeCode)}</p>
            {/if}
            {#if refusal}
              <div class="callout danger" role="alert">
                <div class="callout-body">
                  <span class="t-body">{refusal.title}</span>
                  {#if refusal.detail}<span class="t-caption">{refusal.detail}</span>{/if}
                  <div>
                    <Button variant="outline" size="sm" onclick={editRefused}>
                      <Pencil size={iconSizes.sm} />
                      {m.common_edit()}
                    </Button>
                  </div>
                </div>
              </div>
            {/if}
          {:else}
            <div class="lines-head">
              <span class="card-h">{m.stock_step_lines()}</span>
              {#if needsRate}
                <div class="lines-switches">
                  <SegmentedControl
                    items={CURRENCIES.map((value) => ({ value, label: value }))}
                    value={currency}
                    onValueChange={(v) => (currency = v === 'USD' ? 'USD' : 'PEN')}
                    aria-label={m.stock_currency()}
                  />
                  <SegmentedControl
                    items={[
                      { value: 'unit', label: m.stock_rate_mode_unit() },
                      { value: 'total', label: m.stock_rate_mode_total() },
                    ]}
                    value={rateMode}
                    onValueChange={setRateMode}
                    aria-label={m.stock_rate_mode()}
                  />
                </div>
              {/if}
              <Button
                variant="outline"
                size="sm"
                onclick={() => (pickerOpen = true)}
                data-assist="stock_entry.item"
              >
                <Plus size={iconSizes.sm} />
                {m.stock_add_items()}
              </Button>
            </div>
            {#if needsRate && fxNeeded}
              <p class="t-caption" class:err-msg={!fxAvailable}>
                {fxAvailable
                  ? m.stock_fx_hint({
                      base: data.fx.base,
                      quote: data.fx.quote,
                      rate: String(data.fx.rate),
                    })
                  : m.stock_fx_missing({ base: currency, quote: data.fx.currency })}
              </p>
            {/if}

            {#if lines.length === 0}
              <p class="t-caption">{m.stock_lines_empty()}</p>
            {:else}
              {@render linesTable(null)}
              {#if type === 'adjustment'}
                <p class="t-caption">{m.stock_adjustment_hint()}</p>
              {/if}
            {/if}
          {/if}

          {#if err}<p class="err-msg">{err}</p>{/if}
          <div class="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onclick={saveDraft}
              disabled={!allValid}
              loading={busy}
            >
              {m.stock_save_draft()}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onclick={saveAndSubmit}
              disabled={!allValid || exchangeCode !== null}
              loading={busy}
              data-assist="stock_entry.submit"
            >
              {isExchange ? m.stock_exchange_submit() : m.stock_submit()}
            </Button>
          </div>
        </div>
      {/if}
    </div>
  </div>
</div>

{#snippet linesTable(side: Side | null)}
  <table class="mini-table">
    <thead>
      <tr>
        <th>{m.stock_field_item()}</th>
        <th class="num">{m.stock_field_qty()}</th>
        {#if isExchange}
          <th class="cost-h">{m.stock_exchange_unit_cost()}</th>
          <th class="num">{m.stock_col_value()}</th>
          {#if data.warehouses.length > 1}
            <th id="{uid}-{side ?? 'all'}-wh-col">
              {side === 'out' ? m.stock_field_from_warehouse() : m.stock_field_to_warehouse()}
            </th>
          {/if}
        {/if}
        {#if needsRate}
          <th class="num">
            {rateMode === 'total' ? m.stock_field_line_total() : m.stock_field_rate()}
            <span class="th-unit">{currency}</span>
          </th>
        {/if}
        {#if needsFrom}<th id="{uid}-{side ?? 'all'}-from-col">{m.stock_field_from_warehouse()}</th
          >{/if}
        {#if needsTo}<th id="{uid}-{side ?? 'all'}-to-col">{m.stock_field_to_warehouse()}</th>{/if}
        <th></th>
      </tr>
    </thead>
    <tbody>
      {#each lines as l, i (l.itemId + i)}
        {#if side === null || sideOf(l) === side}
          {@const preview = previewStockChange(type, l, itemById.get(l.itemId), onHandByBin)}
          {@const warn = costWarning(l)}
          <tr bind:this={rowEls[i]} class:invalid={!lineValid(l)} class:flash={flashIndex === i}>
            <td class="item-cell" title={itemLabel(l.itemId)}>
              <div class="item-stack">
                <span class="item-code">{itemById.get(l.itemId)?.code ?? l.itemId}</span>
                <span class="item-name">{itemById.get(l.itemId)?.name ?? ''}</span>
                {#if preview}
                  <span class="item-preview t-caption">
                    {#each preview.legs as leg (leg.warehouseId)}
                      <span class="tabular-nums">
                        {preview.legs.length > 1
                          ? m.stock_preview_change_wh({
                              warehouse: warehouseName(leg.warehouseId),
                              before: fmtQty(leg.before),
                              after: fmtQty(leg.after),
                              uom: preview.uom,
                            })
                          : m.stock_preview_change({
                              before: fmtQty(leg.before),
                              after: fmtQty(leg.after),
                              uom: preview.uom,
                            })}
                      </span>
                    {/each}
                    {#if preview.equivalent}
                      <span class="tabular-nums">
                        {m.stock_preview_equiv({
                          qty: fmtQty(preview.equivalent.qty),
                          uom: preview.equivalent.uom,
                        })}
                      </span>
                    {/if}
                  </span>
                {/if}
              </div>
            </td>
            <td class="num">
              <NumberInput
                presentation="bare"
                class="inp cell-in num"
                min={0}
                step={0.01}
                bind:value={() => textNumber(l.qty), (v) => (l.qty = numberText(v))}
                ariaLabel={m.stock_field_qty()}
                data-assist="stock_entry.qty"
              />
            </td>
            {#if isExchange}
              {@const rate = exchangePreview?.rate.get(l) ?? 0}
              <td class="t-caption cost-cell tabular-nums">
                {side === 'out'
                  ? m.stock_exchange_avg_cost({ cost: formatMoney(rate) })
                  : m.stock_exchange_unit_calc({ cost: formatMoney(rate) })}
              </td>
              <td class="num">{formatMoney((Number(l.qty) || 0) * rate)}</td>
              {#if data.warehouses.length > 1}
                <td class="wh-cell">
                  {#if side === 'out'}
                    <Combobox
                      id={`line-${i}-from`}
                      items={data.warehouses}
                      itemToValue={(w) => w.id}
                      itemToString={(w) => w.name}
                      placeholder={m.stock_field_from_warehouse()}
                      labelledBy="{uid}-{side ?? 'all'}-wh-col"
                      bind:value={l.fromWarehouseId}
                    />
                  {:else}
                    <Combobox
                      id={`line-${i}-to`}
                      items={data.warehouses}
                      itemToValue={(w) => w.id}
                      itemToString={(w) => w.name}
                      placeholder={m.stock_field_to_warehouse()}
                      labelledBy="{uid}-{side ?? 'all'}-wh-col"
                      bind:value={l.toWarehouseId}
                    />
                  {/if}
                </td>
              {/if}
            {/if}
            {#if needsRate}
              <td class="num">
                {#if rateRequired(l)}
                  <NumberInput
                    presentation="bare"
                    class="inp cell-in num {warn ? 'cost-warn-in' : ''}"
                    min={0}
                    step={0.01}
                    bind:value={() => textNumber(l.rate), (v) => (l.rate = numberText(v))}
                    ariaLabel={m.stock_field_rate()}
                    aria-describedby={warn ? `cost-warn-${i}` : undefined}
                    data-assist="stock_entry.rate"
                  />
                {:else if type === 'adjustment'}
                  <span class="t-caption">{m.stock_adjustment_rate_na()}</span>
                {/if}
              </td>
            {/if}
            {#if needsFrom}
              <td class="wh-cell">
                <Combobox
                  id={`line-${i}-from`}
                  items={data.warehouses}
                  itemToValue={(w) => w.id}
                  itemToString={(w) => w.name}
                  placeholder={m.stock_field_from_warehouse()}
                  labelledBy="{uid}-{side ?? 'all'}-from-col"
                  bind:value={l.fromWarehouseId}
                />
              </td>
            {/if}
            {#if needsTo}
              <td class="wh-cell">
                <Combobox
                  id={`line-${i}-to`}
                  items={data.warehouses}
                  itemToValue={(w) => w.id}
                  itemToString={(w) => w.name}
                  placeholder={m.stock_field_to_warehouse()}
                  labelledBy="{uid}-{side ?? 'all'}-to-col"
                  bind:value={l.toWarehouseId}
                />
              </td>
            {/if}
            <td class="actions-cell">
              <Button
                variant="ghost"
                class="rm-btn"
                onclick={() => removeLine(i)}
                aria-label={m.common_remove()}
              >
                <Trash2 size={iconSizes.sm} />
              </Button>
            </td>
          </tr>
          {#if warn}
            <tr class="cost-warn-row">
              <td colspan={lineColumns}>
                <div class="callout warning" role="status" id="cost-warn-{i}">
                  <TriangleAlert size={iconSizes.md} aria-hidden="true" />
                  <div class="callout-body">
                    <span class="t-body tabular-nums">
                      {(warn.high ? m.stock_cost_warn_high : m.stock_cost_warn_low)({
                        rate: formatMoney(warn.unit),
                        times: formatNumber(warn.ratio, { maximumFractionDigits: 0 }),
                        avg: formatMoney(warn.avg),
                      })}
                    </span>
                    {#if warn.high && rateMode === 'unit' && Number(l.qty) > 1}
                      <span class="t-caption tabular-nums">
                        {m.stock_cost_warn_total_hint({
                          qty: fmtQty(Number(l.qty)),
                          unit: formatMoney(warn.unit / Number(l.qty)),
                        })}
                      </span>
                      <div>
                        <Button variant="outline" size="sm" onclick={() => lineIsTotal(i)}>
                          <Check size={iconSizes.sm} />
                          {m.stock_cost_warn_is_total()}
                        </Button>
                      </div>
                    {/if}
                  </div>
                </div>
              </td>
            </tr>
          {/if}
        {/if}
      {/each}
    </tbody>
  </table>
{/snippet}

<StockItemPicker
  bind:open={pickerOpen}
  items={availableItems}
  title={m.stock_add_items()}
  onPick={addItem}
  onUnpick={unpickItem}
  selectionMode="multiple"
  duplicatePolicy="prevent"
  pickedIds={pickedItemIds}
  columnsConfigurable
  storageKey="stock-entry-items"
/>

<style>
  .card {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    background: var(--color-card);
    padding: var(--space-4);
  }
  .card-h {
    font-size: var(--font-size-body);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--color-muted-foreground);
  }
  .type-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: var(--space-2);
  }
  .type-grid :global(.type-btn) {
    padding: var(--space-2);
    border-radius: var(--radius-md);
    border: 1px solid var(--hairline);
    background: transparent;
    cursor: pointer;
    color: var(--color-foreground);
  }
  .type-grid :global(.type-btn:hover) {
    border-color: var(--color-accent);
    color: var(--color-link);
  }
  .fld {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    font-size: var(--font-size-body);
    color: var(--color-muted-foreground);
  }
  .inp,
  td :global(.inp) {
    min-height: var(--control-height-md);
    padding: var(--space-2) var(--space-2);
    font-size: var(--font-size-body);
    border-radius: var(--radius-sm);
    background: var(--color-bg3);
    border: 1px solid var(--hairline);
    color: var(--color-foreground);
    font-family: inherit;
  }
  .cell-in,
  td :global(.cell-in) {
    min-height: 1.7rem;
    padding: 0 var(--space-1);
    width: 5.5rem;
  }
  .cell-in.num,
  td :global(.cell-in.num) {
    text-align: right;
  }
  /* TODO(handoff): on adjustment/transfer entries (5 columns: item, qty,
     rate, from, to) this table already overflows the card's own right edge
     at ~1280px — pre-existing, confirmed unchanged by this PR (diffed
     against origin/master), out of scope here per the ticket ("desktop
     stays as it is"). Needs either a wider card for this route or a
     narrower column set (e.g. collapse from/to into one "warehouse" combo
     with a direction toggle) — see specs/ for the stock entries UI. */
  .mini-table {
    width: 100%;
    font-size: var(--font-size-body);
    border-collapse: collapse;
    table-layout: fixed;
  }
  .mini-table th:first-child {
    width: 32%;
  }
  .mini-table th:last-child {
    width: 2.5rem;
  }
  .mini-table th.num {
    width: 6.5rem;
  }
  .mini-table th {
    text-align: left;
    font-weight: 500;
    color: var(--color-muted-foreground);
    padding: var(--space-1) var(--space-2);
    border-bottom: 1px solid var(--hairline);
  }
  .mini-table td {
    padding: var(--space-1) var(--space-2);
    border-bottom: 1px solid var(--hairline);
  }
  .mini-table .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .mini-table tr.invalid td {
    background: color-mix(in srgb, var(--color-warning-fg) 7%, transparent);
  }
  .mini-table tr.flash td {
    animation: line-flash var(--duration-slow) var(--ease-standard);
  }
  @keyframes line-flash {
    from {
      background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    }
    to {
      background: transparent;
    }
  }
  .mini-table :global(.rm-btn) {
    background: none;
    border: none;
    color: var(--color-muted-foreground);
    cursor: pointer;
  }
  .mini-table :global(.rm-btn):hover {
    color: var(--color-destructive);
  }
  /* The td must stay a table-cell (a flex td breaks the row box and pushes
     the trailing cells past the card edge); the stack is an inner div. */
  .item-cell {
    max-width: 14rem;
  }
  .item-stack {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    min-width: 0;
  }
  .staged-tools {
    display: flex;
    justify-content: flex-end;
  }
  .staged-files {
    display: flex;
    flex-direction: column;
  }
  .staged-files.cards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    gap: var(--space-3);
  }
  .lines-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .lines-switches {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-inline-start: auto;
  }
  .th-unit {
    margin-inline-start: var(--space-1);
    font-weight: 400;
    color: var(--color-text-tertiary);
  }
  .item-code {
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .item-name {
    color: var(--color-muted-foreground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Stock-change preview: a caption under the article, so it costs the
     already-overflowing row no horizontal space. Wraps on a transfer, which
     shows one chunk per warehouse. */
  .item-preview {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-0-5) var(--space-2);
    color: var(--color-text-tertiary);
  }

  /* Narrow viewports: the fixed-width table columns (qty/rate/warehouse
     selects) no longer fit side by side, so each row wraps its cells
     instead of forcing the card (and page) to scroll horizontally. */
  @media (max-width: 768px) {
    .mini-table,
    .mini-table tbody,
    .mini-table tr,
    .mini-table td {
      display: block;
      width: auto;
      max-width: none;
    }
    .mini-table thead {
      display: none;
    }
    .mini-table tr {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-2);
      padding: var(--space-2) 0;
    }
    .mini-table td {
      padding: 0;
      border-bottom: none;
    }
    .mini-table td.item-cell {
      flex: 1 1 100%;
    }
    .mini-table td.num {
      flex: 0 1 6rem;
    }
    .mini-table td.wh-cell {
      flex: 1 1 9rem;
      min-width: 0;
    }
    .mini-table td.actions-cell {
      flex: 0 0 auto;
      margin-left: auto;
    }
  }
  .err-msg {
    font-size: var(--font-size-body);
    color: var(--color-destructive);
  }
  /* Canje (spec 142): "Entregas" / "Recibes" sections + value and refusal callouts. */
  .xsec {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .xsec-h {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }
  .cost-h {
    width: 30%;
  }
  .cost-cell {
    color: var(--color-text-tertiary);
  }
  .callout {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-lg);
    border: 1px solid;
  }
  .callout-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .callout.info {
    background: var(--color-info-surface);
    border-color: var(--color-info-border);
    color: var(--color-info-fg);
  }
  .callout.danger {
    background: var(--color-danger-surface);
    border-color: var(--color-danger-border);
    color: var(--color-danger-fg);
  }
  /* Spec 144: unit-vs-total cost warning under a receipt line. */
  .callout.warning {
    background: var(--color-warning-surface);
    border-color: var(--color-warning-border);
    color: var(--color-warning-fg);
  }
  .mini-table tr.cost-warn-row td {
    padding: var(--space-2) 0;
  }
  .mini-table :global(.inp.cost-warn-in) {
    border-color: var(--color-warning-border);
  }
</style>
