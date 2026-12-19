<script module lang="ts">
  import type { Snippet } from 'svelte';
  import type { FilterGroup, FilterKind, FilterValue } from './filters';
  import type { GroupSpec } from './group-by';

  export type { FilterGroup, FilterKind, FilterValue };

  /** Row height preset — drives the virtualizer estimate and `--dt-row-h`. */
  export type Density = 'compact' | 'normal' | 'comfortable';
  /** How the table is sized: fill its flex parent, hug its rows, or a CSS length. */
  export type TableHeight = 'fill' | 'fit' | (string & {});
  /** Individually switchable toolbar/header affordances — see the `chrome` prop. */
  export type ChromeFeature =
    'search' | 'columns' | 'export' | 'add' | 'bulk' | 'reorder' | 'filter';

  /**
   * A single column definition for the shared {@link DataTable}. One typed array
   * of these drives every toolset: render, sort, enum-filter, global search,
   * show/hide, reorder, resize, wrap, aggregate, inline-edit, and CSV/XLSX
   * export. Everything is optional except `key`/`label`.
   */
  export type DataColumn<T> = {
    /** Stable id — used for visibility/order/width state and as the default accessor key. */
    key: string;
    /** Header text (already localized). */
    label: string;
    /** Value used for sort, enum-filter, global search, aggregate, and default cell/export.
     *  Defaults to `(row) => (row as any)[key]`. */
    accessor?: (row: T) => unknown;
    /** Render this column via the table's `cell` snippet instead of default text.
     *  (Snippets can't live on the column object — a duplicate-`svelte` brand clash —
     *  so custom cells are switched on `key` inside one `cell` snippet prop, or
     *  passed per column through the `cells` RECORD, which needs no flag here.) */
    custom?: boolean;
    /** Render this column's header via the table's `headerCell` snippet (label stays for menus). */
    customHeader?: boolean;
    /** Absorb the pane's leftover width (instead of the trailing spacer); `width` becomes its minimum. */
    fill?: boolean;
    align?: 'left' | 'right' | 'center';
    /** Initial width in px (user can resize unless `resizable: false`). */
    width?: number;
    headerClass?: string;
    cellClass?: string;

    /** Clickable sort header. Default true. */
    sortable?: boolean;
    /** Custom comparator (ascending). Default compares `accessor` values. */
    sortFn?: (a: T, b: T) => number;

    /** Per-column filter in the header (uses the shared ColumnFilter popover). */
    filter?: {
      /** `enum` (default) = multi-select over `options`. `text` = case-insensitive
       *  contains. `number`/`date` = an INCLUSIVE min/max range. */
      kind?: FilterKind;
      /** Required for the `enum` kind; ignored by the others. */
      options?: () => { value: string; label: string }[];
      match?: (row: T) => unknown;
      /** Render option icons via the table's `filterOptionIcon` snippet. */
      icon?: boolean;
      align?: 'left' | 'right';
    };

    /** Can be hidden via the column menu. Default true. */
    hideable?: boolean;
    /** Start hidden (still toggleable). Default false. */
    defaultHidden?: boolean;
    /** Allow drag-resizing the column. Default true. */
    resizable?: boolean;
    /** Force numeric treatment for the header-aggregate menu (else auto-detected). */
    numeric?: boolean;
    /** This column holds money — sum/avg aggregates render with the currency
     *  symbol via `formatMoney`. Pass an ISO code to override the org default. */
    money?: boolean | string;

    /** Primitive value type. Drives the default renderer (boolean check,
     *  localized date, select label), the in-place editor widget, and fill
     *  coercion. Defaults to `'text'` (or `'number'` when `numeric`/`money` is set). */
    type?: CellType;
    /** Options for a `select` column (value = what the draft carries). */
    options?: () => { value: string; label: string }[];
    /** Inline-editable cell (Notion-style: click selects, click again / Enter /
     *  typing opens the editor; Excel fill handle repeats the selection down or
     *  up). Every commit calls `onSaveRow` with the FULL editable snapshot plus
     *  the change, so a caller's partial PATCH never wipes sibling fields. */
    editable?: boolean;
    /** A custom-rendered cell owns its editor and persistence, but still obeys
     *  the table permission and organization field-editability switches. */
    customEditable?: boolean;

    /** Include in export. Default true. */
    exportable?: boolean;
    /** Export value. Defaults to `accessor`. */
    exportValue?: (row: T) => string | number;
    /** Checked by default in the export dialog. Defaults to `!defaultHidden`. */
    exportDefault?: boolean;
  };

  /** Primitive cell types — see {@link DataColumn.type}. */
  export type CellType = 'text' | 'number' | 'boolean' | 'date' | 'select';

  /** Draft map handed to `onSaveRow` — column `key` → current value as a string
   *  (`boolean` ⇒ `'true'|'false'`, `date` ⇒ `'YYYY-MM-DD'`, `select` ⇒ option value). */
  export type EditDraft = Record<string, string>;

  /** Runtime policy passed to custom cells. Domain components keep their own
   * persistence outside DataTable while sharing its editability contract.
   * `open`/`onOpenChange` wire the cell into DataTable's own selection: the
   * cell is selected on the first click, and a second click / Enter on the
   * SELECTED cell flips `open` true so the cell can mount its own editor
   * (e.g. a tag popover) instead of owning a separate always-visible trigger.
   * `onOpenChange(false)` tells DataTable to clear it (Escape/outside-click/
   * a value picked). */
  export type DataCellContext = {
    canEdit: boolean;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  };

  /** Header-aggregate modes (non-exclusive per column). */
  export type AggMode = 'sum' | 'avg' | 'count';

  /** A bulk action shown in the toolbar kebab when rows are selected. */
  export type BulkAction<T> = {
    label: string;
    danger?: boolean;
    onSelect: (ids: Set<string>, rows: T[]) => void;
  };

  /** One server-mode query — fired on every search/sort/filter/page change. */
  export type ServerQuery = {
    search: string;
    /** The PRIMARY sort (multi-sort's first entry), for one-key server APIs. */
    sort: { key: string; dir: 'asc' | 'desc' } | null;
    /** Every active sort, in precedence order (`maxSort > 1`). Always supplied by
     *  the table; optional so a caller can still build a query literal by hand. */
    sorts?: { key: string; dir: 'asc' | 'desc' }[];
    /** One encoded value per active column key: an `enum` joins its values with
     *  commas, `text` passes through, a range encodes as `min~max`. */
    filters: Record<string, string>;
    /** The structured form of the same selections, for a richer server API. */
    filterValues?: Record<string, FilterValue>;
    page: number;
    pageSize: number;
  };

  /**
   * Opt-in server mode (spec 2026-08-13 §S4): absent ⇒ current client-only
   * behavior, byte-identical, for every existing consumer. Present ⇒ `data` is
   * rendered as-is (the caller already applied search/filter/sort/page), the
   * "showing" label and pager read `total` instead of `data.length`, and every
   * interaction calls `onQuery` instead of mutating the table locally.
   */
  export type ServerMode = {
    total: number;
    loading?: boolean;
    /** Rows per page. Defaults to the first page's `data.length`. */
    pageSize?: number;
    /** Scroll pagination: instead of prev/next buttons, nearing the bottom of
     *  the scroll container requests the next page via `onQuery` — the CALLER
     *  appends the new rows to `data` (page 1 replaces, page >1 appends). */
    infinite?: boolean;
    onQuery: (q: ServerQuery) => void;
    /** Delegate export to a server endpoint so it covers the full filtered set. */
    onExport?: (format: 'csv' | 'xlsx', keys: string[]) => void;
    exportFormats?: ('csv' | 'xlsx')[];
    /** Resolve ids for the complete current filter, beyond loaded rows. */
    onSelectAllMatching?: () => Promise<string[]>;
  };
</script>

<script lang="ts" generics="T">
  import { tick, untrack, onDestroy, onMount } from 'svelte';
  import { tryUseActions } from '$lib/services/actions/context';
  import type { CommandContext, CommandOutcome } from '$lib/services/actions/definition';
  import {
    createRowSaveController,
    completeRowSaves,
    runDraftCommand,
    type RowSaveResult,
    type RowOutcome,
    type RowSaveController,
  } from './row-save';
  import { browser } from '$app/environment';
  import { density as shellDensity, tableDensityFor } from '$lib/state/ui/density.svelte';
  import * as m from '$lib/paraglide/messages';
  import { announce } from '$lib/a11y/announce';
  import { languageTag } from '$lib/paraglide/runtime';
  import {
    ArrowUp,
    ArrowDown,
    ChevronsUpDown,
    ChevronLeft,
    ChevronRight,
    Columns3,
    Check,
    Minus,
    Download,
    Plus,
    X,
    GripVertical,
    WrapText,
    Sigma,
    Divide,
    Hash,
    ArrowUpRight,
    Settings2,
    ChevronDown,
    ListFilter,
    MoreHorizontal,
    EyeOff,
  } from 'lucide-svelte';
  import {
    Button,
    EmptyState,
    Skeleton,
    Tooltip,
    Dropdown,
    Select,
    Popover,
    Toggle,
    Input,
    SegmentedControl,
    Link,
    iconSizes,
    DateInput,
    NumberInput,
  } from '$lib/components/ui';
  import type { DropdownItem } from '$lib/components/ui/Dropdown.svelte';
  import type { NumberInputDraft } from '$lib/components/ui/NumberInput.svelte';
  import ContextMenu from '$lib/components/ui/ContextMenu.svelte';
  import { findRecordAction, type RecordAction } from '$lib/records/actions';
  import { page } from '$app/state';
  import { useViewMemory } from '$lib/shell/view-context';
  import { viewKey } from '$lib/shell/view-memory';
  import { floatingLayer } from '$lib/components/ui/floating-layer.svelte';
  import { appLocale, formatMoney } from '$lib/utils/format';
  import { can } from '$lib/state/features/permissions.svelte';
  import { toastError, toastSuccess, toastWarning } from '$lib/state/ui/toast.svelte';
  import { invalidate } from '$lib/navigation';
  import { preferenceKey, preferenceOwner } from '$lib/state/ui/scoped-preference.svelte';
  import { catalogIds, layoutRecord } from '$lib/components/data-view/layout-catalog';
  import { syncPreferenceToServer } from '$lib/state/ui/preference-sync.svelte';
  import {
    openModeFor,
    inPeek,
    peekClick,
    openRecord,
    isOpenMode,
    OPEN_MODES,
    userOpenModes,
    type OpenMode,
  } from '$lib/records/peek.svelte';
  import {
    bulkEditableColumns,
    bulkEditJobs,
    planCustomBulkEdit,
    resolveRowOpen,
  } from './bulk-edit';
  import TagOptionList from '$lib/components/tags/TagOptionList.svelte';
  import TagChip from '$lib/components/tags/TagChip.svelte';
  import {
    tagBulkState,
    tagBulkIntent,
    bulkLinkTags,
    retryTagBulkOperations,
    type TagBulkOperation,
  } from '$lib/components/tags/tag-bulk';
  import {
    reconcileProjectionSelection,
    rowSelectionCounts,
    sameSelection,
    type RowSelectionMode,
  } from './selection';
  import type { CalTag } from '$lib/components/scheduling/calendar/types';
  import type { TagScope } from '$lib/tags/scope';
  import CompactSearch from '$lib/components/ui/CompactSearch.svelte';
  import ColumnFilter from './ColumnFilter.svelte';
  import FilterAddMenu from './FilterAddMenu.svelte';
  import FilterChip from './FilterChip.svelte';
  import AdvancedFilterBuilder from './AdvancedFilterBuilder.svelte';
  import ExportDialog from './ExportDialog.svelte';
  import GroupByPicker from './GroupByPicker.svelte';
  import {
    emptyFilter,
    emptyRule,
    filterToParam,
    isFilterActive,
    matchesFilter,
    matchesGroup,
    newId,
    opsFor,
    type FilterColumnMeta,
  } from './filters';
  import { opLabel } from './filter-ops';
  import { groupRows, type RowGroup } from './group-by';
  import { toTsv, toHtmlTable, parseTsv } from './clipboard';
  import { downloadCsv, downloadXlsx, type Rows } from '$lib/export/table-export';
  import { createHotkeysAttachment } from '$lib/hotkeys';
  import { createVirtualizer } from '$lib/virtual/virtualizer.svelte';
  import { tableConfig } from '$lib/tables/config.svelte';
  import { TABLE_BY_ID } from '$lib/tables/defs';
  import { formatId, resolveTable } from '$lib/tables/registry';
  import {
    CUSTOM_PROPERTY_QUERY_RECORDS_MAX,
    customPropertyColumnKey,
    dateRuleOptions,
    validateCustomPropertyValue,
  } from '$lib/tables/custom-properties';
  import type {
    CustomPropertyBundle,
    CustomPropertyDefinition,
    CustomPropertyTableId,
    CustomPropertyValue,
    CustomPropertyValueCell,
  } from '$lib/tables/custom-properties';
  import CustomPropertyCell from './custom-properties/CustomPropertyCell.svelte';
  import CustomPropertyManager from './custom-properties/CustomPropertyManager.svelte';
  import {
    createCustomPropertyManagerActions,
    createCustomPropertyValueActions,
    loadCustomPropertyBundle,
    loadCustomPropertyDefinitions,
  } from './custom-properties/api';
  import type { CustomPropertyTableConfig } from './custom-properties/types';
  import { customPropertyColumns } from './custom-properties/columns';
  import { columnEnumOptions, columnFilterKind, filterColumnMetas } from './filter-columns';
  import {
    customPropertyDateValue,
    customPropertyDisplay,
    customPropertySortValue,
    isCustomPropertyRecordAvailable,
  } from './custom-properties/value';

  let {
    variant = 'full',
    data,
    columns: columnsProp,
    tableId,
    idColumn,
    titleColumn,
    openIn,
    rowOpen,
    getRowId,
    searchable,
    searchPlaceholder,
    searchFields,
    search = $bindable(''),
    exportable,
    exportName = 'export',
    selectable = false,
    selectedIds = $bindable(new Set<string>()),
    onSelectionChange,
    bulkActions,
    columnMenu,
    reorderable,
    resizable = true,
    chrome,
    storageKey,
    onRowClick,
    onRowActivate,
    getRowLabel,
    interactionMode = 'grid',
    ariaLabel,
    addLabel,
    onAdd,
    addMenu,
    onAddSelect,
    addDisabled = false,
    canEdit = true,
    onSaveRow,
    onSaveComplete,
    rowSaveController,
    editDisabled = false,
    initialSort,
    initialFilters,
    // server mode
    server,
    // expansion
    getSubRows,
    expandedContent,
    isExpandable,
    initialExpanded,
    expanded = $bindable(new Set<string>(initialExpanded ?? [])),
    // geometry
    density,
    height,
    virtualize,
    stickyColumns = 0,
    // states
    loading = false,
    loadingRows = 6,
    error,
    onRetry,
    // sort / filter
    sort = $bindable(
      initialSort ? [{ key: initialSort.key, dir: initialSort.dir ?? ('asc' as const) }] : [],
    ),
    maxSort = 1,
    filters = $bindable(
      Object.fromEntries(
        Object.entries(initialFilters ?? {}).map(([key, values]) => [
          key,
          { kind: 'enum' as const, values },
        ]),
      ),
    ),
    filterChips = true,
    advanced = $bindable(null),
    filterBar,
    // grouping / footer
    groupBy,
    groupOptions,
    groupValue = $bindable(''),
    onGroupChange,
    groupNoneLabel,
    footer = false,
    initialAggregates,
    rowActionsMode = 'hover',
    rowActionsWidth = 76,
    rowClass,
    rowStyle,
    // slots
    cell,
    cells,
    headerCell,
    headers,
    rowActions,
    rowContextMenu,
    groupRow,
    footerCell,
    errorContent,
    empty,
    chips,
    filterOptionIcon,
    toolbar,
    actions,
    options,
    customProperties,
    tagScope,
    tagsOf,
    emptyMessage,
    class: className = '',
    style: styleProp,
    ...rest
  }: {
    /** `plain` = embedded read-mostly table (detail cards, panels): no search /
     *  column menu / reorder by default (resize IS on — owner directive
     *  2026-09-26: every primitive table view lets you adjust column widths),
     *  intrinsic height (the PAGE scrolls), every row rendered — no
     *  virtualizer. Height is intrinsic but
     *  WIDTH is still contained: the table keeps its `min-width` (fixed column
     *  layout), so the wrapper owns an `overflow-x` scroller. Without it a
     *  wider-than-its-card table pushed the whole page wider and the nearest
     *  scrolling ancestor scrolled every sibling card sideways with it
     *  (root-caused 2026-09-25 on /stock/entries/[id]). `full` (default) is the
     *  module-page table: chrome on, fills its flex parent, virtualized.
     *
     *  `variant` is only a PRESET — it fills defaults for orthogonal knobs and
     *  never overrides one a caller passed:
     *
     *  | knob            | `full`  | `plain`                      |
     *  |-----------------|---------|------------------------------|
     *  | `searchable`    | `true`  | `false`                      |
     *  | `columnMenu`    | `true`  | `false`                      |
     *  | `reorderable`   | `true`  | `false`                      |
     *  | `exportable`    | `false` | `false`                      |
     *  | `resizable`     | `true`  | `true` (owner directive)     |
     *  | `height`        | `fill`  | `fit`                        |
     *  | `virtualize`    | `true`  | `false` (`true` with `height`)|
     *
     *  `chrome` overrides the first four in one go; an explicit per-item prop
     *  still wins over both. */
    variant?: 'full' | 'plain';
    data: T[];
    columns: DataColumn<T>[];
    /** Registry id (`$lib/tables/defs`, e.g. `stock.items`): applies the org's
     *  table config — ID prefix, field label overrides, default visibility,
     *  editing switched off — as set on /settings/tables. */
    tableId?: string;
    /** Leading ID column: `PREFIX` + the entity's HUMAN code (never the UUID).
     *  Read-only by contract; the prefix comes from the org config (or the
     *  registry default) when `tableId` is set. */
    idColumn?: { value: (row: T) => string | number | null | undefined; label?: string };
    /** The Title column — the clickable field that opens the record. Its cell
     *  stays editable when the column is; the link is the text when it is not,
     *  and always a hover "open" affordance (Notion). */
    titleColumn?: { key: string; href: (row: T) => string };
    /** Explicit open mode for records opened from this table (title link, `.dt-open`,
     *  a plain row click via `rowOpen`). Wins over the org's `tableId` config. */
    openIn?: OpenMode;
    /** A plain row click opens the title href in the resolved mode. Defaults to
     *  true when `titleColumn` is set and no `onRowClick` was passed. */
    rowOpen?: boolean;
    getRowId: (row: T) => string;
    searchable?: boolean;
    searchPlaceholder?: string;
    searchFields?: (row: T) => string;
    search?: string;
    exportable?: boolean;
    exportName?: string;
    selectable?: boolean;
    selectedIds?: Set<string>;
    onSelectionChange?: (ids: Set<string>, rows: T[]) => void;
    /** Bulk actions in the toolbar kebab (shown when rows are selected). */
    bulkActions?: BulkAction<T>[];
    columnMenu?: boolean;
    reorderable?: boolean;
    resizable?: boolean;
    /** Decompose the chrome bundle: `false` = none, or list exactly the
     *  affordances to keep. An explicit `searchable`/`columnMenu`/`reorderable`/
     *  `exportable` still wins over this (they are the per-item form). */
    chrome?: boolean | ChromeFeature[];
    storageKey?: string;
    onRowClick?: (row: T) => void;
    /** Logical row after sorting/filtering; single click remains separate. */
    onRowActivate?: (row: T, context: { source: 'double-click' | 'keyboard' }) => void;
    getRowLabel?: (row: T) => string;
    /** Grid preserves spreadsheet selection/copy; table opts into native reading semantics. */
    interactionMode?: 'table' | 'grid';
    /** What the table lists ("API keys", "Customers"), translated. Required: a page with two
     *  tables called "Table" tells a screen-reader user nothing. */
    ariaLabel: string;
    addLabel?: string;
    onAdd?: () => void;
    /** When provided, the + button opens this menu instead of calling onAdd. */
    addMenu?: DropdownItem[];
    onAddSelect?: (value: string) => void;
    addDisabled?: boolean;
    /** Permission gate for cell editing (the server enforces its own). */
    canEdit?: boolean;
    /** Share row ordering with sibling controls on the same entity. */
    rowSaveController?: RowSaveController;
    /** Persist one row's editable snapshot. Resolve `false`/throw ⇒ the changed
     *  cells retain their draft on failure. Rich outcomes distinguish an acknowledged
     *  write from a failed refresh. Unknown writes require authoritative reload. */
    onSaveRow?: (row: T, draft: EditDraft, context?: CommandContext) => Promise<RowSaveResult>;
    /** Projection refresh, coalesced once after each committed edit/fill batch. */
    onSaveComplete?: () => Promise<void>;
    editDisabled?: boolean;
    initialSort?: { key: string; dir?: 'asc' | 'desc' };
    initialFilters?: Record<string, string[]>;
    /** Opt-in server mode — see {@link ServerMode}. Absent ⇒ current client-only behavior. */
    server?: ServerMode;
    /** Same-shape children rendered as indented sub-rows when a row is expanded. */
    getSubRows?: (row: T) => T[] | null | undefined;
    /** Custom block rendered under a row when expanded (different-shape children). */
    expandedContent?: Snippet<[T]>;
    /** Gate the expand affordance (default: has sub-rows, or `expandedContent` is set). */
    isExpandable?: (row: T) => boolean;
    /**
     * Row ids to start expanded. Re-seeded whenever the SET of ids changes, so
     * switching a grouping axis re-opens the new groups instead of leaving the
     * user facing a wall of collapsed headers; a manual collapse survives until
     * then. Without this, `getSubRows` grouping renders headers only, and at a
     * POS that means an extra click before every sale.
     */
    initialExpanded?: string[];
    /** Bindable set of expanded row ids — `bind:expanded` to open/close rows from outside. */
    expanded?: Set<string>;
    /** Row height preset: 36 / 44 / 52 px, published as `--dt-row-h`. Unset =
     *  follow the shell density preference (`tableDensityFor`). */
    density?: Density;
    /** `fill` (default for `full`) stretches to the flex parent, `fit` (default
     *  for `plain`) hugs its rows and lets the PAGE scroll, and any CSS length
     *  makes a fixed scroll pane — which is what a caller wrapping the table in
     *  a `height: 22rem` div was reaching for. */
    height?: TableHeight;
    /** Row virtualization. Defaults to `variant === 'full'`, plus any table with
     *  a fixed `height` (it owns a scroll pane, so it can window its rows). */
    virtualize?: boolean;
    /** Freeze the first N DATA columns (after the checkbox/expand gutters). */
    stickyColumns?: number;
    /** Render `loadingRows` skeleton rows instead of the empty state. */
    loading?: boolean;
    loadingRows?: number;
    /** Non-nullish ⇒ the table renders `errorContent` (or a message + retry)
     *  instead of rows. */
    error?: unknown;
    onRetry?: () => void;
    /** Active sorts in precedence order. One entry = today's single sort. */
    sort?: { key: string; dir: 'asc' | 'desc' }[];
    /** How many columns may sort at once. `1` (default) = today's behavior;
     *  above 1, Shift+clicking a header APPENDS instead of replacing. */
    maxSort?: number;
    /** Active column filters, keyed by column key. */
    filters?: Record<string, FilterValue>;
    /** Render a removable chip per active column filter + "Clear all". */
    filterChips?: boolean;
    /** Notion-style advanced rule tree (And/Or groups over any filterable
     *  column), layered on top of `filters` after the per-column matches.
     *  Ignored in server mode (ledger: no server parser for the rule tree
     *  yet) — the "+ Filter" menu hides "Add advanced filter" there too. */
    advanced?: FilterGroup | null;
    /** Shows the toolbar "+ Filter" entry point. Defaults to `true` when any
     *  column declares `filter` on a `full`-variant table, `false` otherwise
     *  (e.g. `variant="plain"`). */
    filterBar?: boolean;
    /** Bucket rows under synthetic header rows along one axis. */
    groupBy?: GroupSpec<T>;
    /** Toolbar "Group by" picker options (spec 2026-09-29 table-toolbar): when
     *  given, renders `GroupByPicker` in the grouped view-tools segment. Purely
     *  a UI affordance for CHOOSING an axis — the caller still builds the
     *  actual `groupBy` GroupSpec from the picked `groupValue` (see
     *  /pos/catalog for the reference wiring). */
    groupOptions?: { value: string; label: string }[];
    /** Current picked axis. `''` = no grouping. */
    groupValue?: string;
    /** Fires with the new value (in addition to `bind:groupValue`). */
    onGroupChange?: (value: string) => void;
    /** Label for the "no grouping" choice, prepended to `groupOptions`. */
    groupNoneLabel?: string;
    /** Render a footer row from the columns' active header aggregates. */
    footer?: boolean;
    /** Aggregates active before the user picks any (a persisted layout wins). */
    initialAggregates?: Record<string, AggMode[]>;
    /** `hover` (default) reveals row actions on row hover / keyboard focus;
     *  `always` keeps them visible. */
    rowActionsMode?: 'hover' | 'always';
    /** Width (px) of the sticky actions column; raise it for text-label actions. */
    rowActionsWidth?: number;
    /** Extra classes / inline style for a row's `<tr>` (severity tints, etc.). */
    rowClass?: (row: T) => string | undefined;
    rowStyle?: (row: T) => string | undefined;
    cell?: Snippet<[T, DataColumn<T>, DataCellContext]>;
    /** Per-column cell snippets, consulted BEFORE `cell` and needing no
     *  `custom: true` flag. A record sidesteps the brand clash that keeps
     *  snippets off the column object. */
    cells?: Record<string, Snippet<[T, DataColumn<T>, DataCellContext]>>;
    /** Custom header content per column (switch on `col.key`; render nothing to fall back to `label`). */
    headerCell?: Snippet<[DataColumn<T>]>;
    /** Per-column header snippets. A filterable column keeps its filter control. */
    headers?: Record<string, Snippet<[DataColumn<T>]>>;
    /** Per-row controls in the sticky trailing actions column. Clicks inside it
     *  never reach `onRowClick`. */
    rowActions?: Snippet<[T]>;
    /** Same typed catalog used by the row kebab and record cards. */
    rowContextMenu?: (row: T) => RecordAction[];
    /** Content of a `groupBy` header row (default: label + row count). */
    groupRow?: Snippet<[string, T[]]>;
    /** One footer cell, per active aggregate (default: the formatted value). */
    footerCell?: Snippet<[DataColumn<T>, AggMode, unknown]>;
    errorContent?: Snippet<[unknown]>;
    /** Replaces the default `emptyMessage` block. */
    empty?: Snippet;
    /** Extra chips appended to the filter-chip bar. */
    chips?: Snippet;
    filterOptionIcon?: Snippet<[string]>;
    toolbar?: Snippet;
    actions?: Snippet;
    /** Page-level view switches (e.g. "Show archived") rendered as the first
     *  section of the ⚙ Table options menu, so a table's toggles live with its
     *  other settings instead of in the page header. */
    options?: Snippet;
    /** Preloaded custom-property definitions and values for a registered primary table. */
    customProperties?: CustomPropertyTableConfig<T>;
    /** Tag scope for the bulk bar's "Tags" action (`stock`/`catalog`/`crm`).
     *  Requires `tagsOf` too — absent either, the action stays hidden. */
    tagScope?: TagScope;
    /** Current MANUAL tag ids on a row (never rule-derived/auto ones — those
     *  stay read-only), for the bulk "Tags" popover's add/remove checkmarks. */
    tagsOf?: (row: T) => string[];
    emptyMessage?: string;
    class?: string;
    style?: string;
  } & Record<string, unknown> = $props();

  // ── `variant` / `chrome` preset resolution ────────────────────────────────
  // Precedence: an explicit per-item prop > `chrome` > the variant preset. That
  // ordering is what lets `variant` stay a pure preset (see its doc comment):
  // nothing here can override a value the caller actually passed.
  const fullVariant = $derived(variant !== 'plain');
  function chromeOn(feature: ChromeFeature, preset: boolean): boolean {
    if (chrome === undefined) return preset;
    if (typeof chrome === 'boolean') return chrome;
    return chrome.includes(feature);
  }
  const searchOn = $derived(searchable ?? chromeOn('search', fullVariant));
  const columnMenuOn = $derived(columnMenu ?? chromeOn('columns', fullVariant));
  const reorderOn = $derived(reorderable ?? chromeOn('reorder', fullVariant));
  const exportOn = $derived(exportable ?? chromeOn('export', false));
  const addOn = $derived(chromeOn('add', true));
  const bulkOn = $derived(chromeOn('bulk', true));

  // ── Geometry ──────────────────────────────────────────────────────────────
  // Public CSS variables on the root element: `--dt-row-h` (row height estimate,
  // also the skeleton row height), `--dt-head-h` (sticky header height) and
  // `--dt-sticky-bg` (the opaque paint behind a frozen column — a sticky cell
  // over transparent background lets the scrolling columns bleed through).
  const ROW_H: Record<Density, number> = { compact: 36, normal: 44, comfortable: 52 };
  // Shell density → row preset (spec 013 A): the shell's `compact` (today's
  // default) keeps today's `normal` 44px rows; `comfortable` maps to 52px. An
  // explicit `density` prop always wins.
  const rowDensity = $derived(density ?? tableDensityFor(shellDensity.mode));
  const rowH = $derived(ROW_H[rowDensity] ?? ROW_H.normal);
  const heightMode = $derived<TableHeight>(height ?? (fullVariant ? 'fill' : 'fit'));
  const fixedHeight = $derived(heightMode === 'fill' || heightMode === 'fit' ? null : heightMode);
  const virtualizeOn = $derived(virtualize ?? (fullVariant || fixedHeight !== null));
  const hasError = $derived(error !== undefined && error !== null);
  const stickyCount = $derived(Math.max(0, Math.trunc(stickyColumns)));

  // ── Org table config (settings/tables) + the synthesized ID column ───────
  const tableDef = $derived(tableId ? TABLE_BY_ID.get(tableId) : undefined);
  const cfg = $derived(tableDef ? resolveTable(tableDef, tableConfig()) : null);
  const idPrefix = $derived(cfg?.idPrefix ?? '');
  // svelte-ignore state_referenced_locally
  let customBundle = $state<CustomPropertyBundle | null>(customProperties?.bundle ?? null);
  let customManagerOpen = $state(false);
  let customManagerSelectedId = $state<string | null>(null);
  let customManagerCreate = $state(false);
  // svelte-ignore state_referenced_locally -- seeded once; the effect below synchronizes later bundles.
  let customManagerDefinitions = $state<CustomPropertyDefinition[]>(
    customProperties?.bundle.definitions ?? [],
  );
  let customDefinitionsLoaded = $state(false);
  let customDefinitionsLoadFailed = $state(false);
  let customProjectionFailed = $state(false);
  // svelte-ignore state_referenced_locally -- scope transitions are handled atomically in the effect below.
  let customScopeKey = $state(customProperties?.scopeKey ?? '');
  const customEnabled = $derived(!!tableDef && !!tableId && !!customProperties && !!customBundle);
  const managerActions = createCustomPropertyManagerActions();
  const valueActions = $derived(
    tableId
      ? createCustomPropertyValueActions(
          tableId as CustomPropertyTableId,
          customProperties?.onrefresh,
        )
      : null,
  );
  const customPreviewRecords = $derived.by(() => {
    const config = customProperties;
    const bundle = customBundle;
    if (!config || !bundle) return [];
    const labelColumn = columnsProp.find(
      (column) =>
        column.accessor &&
        !column.numeric &&
        !column.money &&
        column.type !== 'number' &&
        column.type !== 'boolean' &&
        column.type !== 'date',
    );
    return data
      .flatMap((row) => {
        const id = config.recordId(row);
        if (!id || !Object.hasOwn(bundle.recordAccess, id)) return [];
        const rawLabel = labelColumn?.accessor?.(row);
        const label =
          typeof rawLabel === 'string' && rawLabel.trim()
            ? rawLabel.trim()
            : m.custom_columns_formula_row();
        return [{ id, label, values: bundle.values[id] ?? {} }];
      })
      .slice(0, 20);
  });

  $effect(() => {
    const incoming = customProperties?.bundle;
    if (!incoming) {
      customBundle = null;
      customManagerDefinitions = [];
      customDefinitionsLoaded = false;
      return;
    }
    const previousScope = untrack(() => customScopeKey);
    const previousBundle = untrack(() => customBundle);
    const definitionsLoaded = untrack(() => customDefinitionsLoaded);
    const sameScope = previousScope === customProperties?.scopeKey;
    customScopeKey = customProperties?.scopeKey ?? '';
    if (!sameScope) {
      customDefinitionsLoaded = false;
      customManagerOpen = false;
      customManagerSelectedId = null;
      customProjectionFailed = false;
      customDefinitionsLoadFailed = false;
    }
    customBundle =
      sameScope && previousBundle
        ? {
            ...incoming,
            values: { ...previousBundle.values, ...incoming.values },
            recordAccess: { ...previousBundle.recordAccess, ...incoming.recordAccess },
          }
        : incoming;
    if (!sameScope || !definitionsLoaded) customManagerDefinitions = incoming.definitions;
  });

  const customColumns = $derived.by((): DataColumn<T>[] => {
    if (!customEnabled || !customBundle) return [];
    // Keys, kinds, options and match functions come from the shared builder —
    // a page filtering a second view of the same rows resolves `custom:<id>`
    // through it too (`custom-properties/columns.ts`). Sort and export stay
    // here: they need this table's comparator and the viewer's locale.
    return customPropertyColumns<T>(
      customBundle,
      (row) => customProperties?.recordId(row) ?? null,
      { server: !!server },
    ).map(({ definition, column, value }) => ({
      ...column,
      // TODO(handoff): add global server custom-property sort/filter/export planning;
      // see meta proposal 2026-09-26-hub-custom-columns-next-phases.
      sortFn: server
        ? undefined
        : (a: T, b: T) =>
            defaultCmp(
              customPropertySortValue(definition, value(a)) ?? '',
              customPropertySortValue(definition, value(b)) ?? '',
            ),
      exportValue: (row: T) => {
        const raw = value(row);
        return definition.rules.type === 'formula' && typeof raw === 'number'
          ? raw
          : customPropertyDisplay(definition, raw, languageTag(), {
              yes: m.common_yes(),
              no: m.common_no(),
            });
      },
    }));
  });
  const columns = $derived.by((): DataColumn<T>[] => {
    const base = [...columnsProp, ...customColumns];
    if (!idColumn) return base;
    const value = idColumn.value;
    const id: DataColumn<T> = {
      key: '__id',
      label: idColumn.label ?? m.data_table_id(),
      accessor: (row) => formatId(idPrefix, value(row)),
      exportValue: (row) => formatId(idPrefix, value(row)),
      cellClass: 'dt-id',
      width: 96,
      sortFn: (a, b) => defaultCmp(value(a) ?? '', value(b) ?? ''),
    };
    return [id, ...base];
  });
  /** Header label — the org override when there is one. */
  const colLabel = (c: DataColumn<T>): string => cfg?.fields.get(c.key)?.label ?? c.label;
  const instanceId = $props.id();
  const gridMode = $derived(interactionMode === 'grid');
  // The grid ROLE needs rows to own (ARIA required children). The error, loading and empty
  // states render no table, so the wrapper is then a plain focusable region, not an empty grid.
  const gridRole = $derived(gridMode && !hasError && data.length > 0);
  function rowLabel(row: T): string {
    if (getRowLabel) return getRowLabel(row);
    const column = columns.find((c) => c.key === titleColumn?.key) ?? columns[0];
    const value = column ? acc(column)(row) : null;
    return typeof value === 'string' || typeof value === 'number' ? String(value) : getRowId(row);
  }
  const interactiveTarget = (target: EventTarget | null) =>
    target instanceof Element &&
    !!target.closest(
      'button, a, input, select, textarea, [contenteditable=""], [contenteditable="true"], [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"]',
    );
  /** Focus is on a control INSIDE the grid (a button, link or checkbox in a cell). The row
   *  hotkeys for Enter and Space stand down then: the hotkey engine prevents a key before
   *  its callback runs, which left every such control dead to the keyboard. */
  let cellControlFocused = $state(false);
  function trackCellControl(event: FocusEvent) {
    cellControlFocused =
      event.type === 'focusin' && event.target !== wrapperEl && interactiveTarget(event.target);
  }
  function activateRow(row: T, event: MouseEvent) {
    if (interactiveTarget(event.target) || editing || customOpen) return;
    onRowActivate?.(row, { source: 'double-click' });
  }
  function resizeByKey(c: DataColumn<T>, i: number, event: KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const width =
      event.key === 'Home'
        ? 64
        : event.key === 'End'
          ? 1200
          : dataWidth(c, i) + (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 50 : 10);
    widths = { ...widths, [c.key]: Math.max(64, Math.min(1200, width)) };
    persist();
  }
  const isTitle = (c: DataColumn<T>) => !!titleColumn && c.key === titleColumn.key;
  // ── Record open mode (page/modal/tray) ────────────────────────────────────
  const OPEN_MODE_LABEL: Record<OpenMode, () => string> = {
    page: m.record_open_page,
    modal: m.record_open_modal,
    tray: m.record_open_tray,
  };
  // Optimistic local override: `openModeFor` re-derives from `page.data`,
  // which the "for me" write below only reaches after its debounce + the
  // next full data load. This gives the SegmentedControl the usual
  // click-and-it-sticks feel without waiting on that round trip.
  let openModeOverride = $state<OpenMode | null>(null);
  const resolvedOpenMode = $derived(openModeOverride ?? openModeFor(tableId, openIn));
  const rowOpenOn = $derived(resolveRowOpen(!!titleColumn, !!onRowClick, rowOpen));
  function titleAnchorClick(href: string) {
    return (e: MouseEvent) => {
      e.stopPropagation();
      peekClick(href, resolvedOpenMode)(e);
    };
  }
  /** Owner directive 2026-09-29: every table-options change is FOR THE VIEWER
   *  ONLY by default — the SegmentedControl always writes the user's own
   *  preference. Applying it org-wide is a separate, explicit action behind
   *  the kebab (`applyOpenModeOrg` below), gated the same way
   *  (`settings:manage`) an admin/manager/owner role grants. */
  const canSwitchOpenModeOrg = $derived(!!tableId && can('settings:manage'));
  const canSwitchOpenMode = $derived(!!tableId);
  function setOpenMode(mode: string) {
    if (!tableId || !isOpenMode(mode)) return;
    openModeOverride = mode;
    syncPreferenceToServer('tableOpenIn', { ...userOpenModes(), [tableId]: mode });
  }
  /** Kebab-only: pushes the CURRENT resolved mode to the org's table config so
   *  every other viewer gets it too. */
  async function applyOpenModeOrg() {
    if (!tableId || !canSwitchOpenModeOrg) return;
    const res = await fetch('/api/tables/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [tableId]: { openIn: resolvedOpenMode } }),
    });
    if (res.ok) await invalidate('app:table-config');
  }

  const acc = (c: DataColumn<T>) =>
    c.accessor ?? ((row: T) => (row as Record<string, unknown>)[c.key]);
  const editableCols = $derived(columns.filter((c) => c.editable));
  const hasEdit = $derived(!!onSaveRow && editableCols.length > 0);
  const editOn = $derived(hasEdit && canEdit && !editDisabled);
  const colType = (c: DataColumn<T>): CellType =>
    c.type ?? (c.numeric || c.money ? 'number' : 'text');
  const colEditable = (c: DataColumn<T>) =>
    editOn && !!c.editable && (cfg?.fields.get(c.key)?.editable ?? true);
  const customCellCanEdit = (c: DataColumn<T>) =>
    canEdit && !editDisabled && !!c.customEditable && (cfg?.fields.get(c.key)?.editable ?? true);
  const customDefinition = (key: string) =>
    customBundle?.definitions.find((definition) => customPropertyColumnKey(definition.id) === key);

  // ── Floating bulk bar: "Edit property" reuses the row-save contract for
  //    built-in columns, and the custom-property values API for those ──────
  const bulkEditCols = $derived(
    editOn ? bulkEditableColumns(columns, (key) => cfg?.fields.get(key)?.editable ?? true) : [],
  );
  const bulkEditCustomCols = $derived(
    customEnabled && customBundle && valueActions
      ? customColumns.filter((c) => customDefinition(c.key)?.rules.type !== 'formula')
      : [],
  );
  const bulkEditAllCols = $derived([...bulkEditCols, ...bulkEditCustomCols]);
  let bulkEditKey = $state<string | null>(null);
  let bulkEditValue = $state('');
  /** Staged option ids for a custom select/multi_select bulk edit. */
  let bulkEditOptions = $state<string[]>([]);
  let bulkEditApplying = $state(false);
  const resolvedBulkEditKey = $derived(bulkEditKey ?? bulkEditAllCols[0]?.key ?? null);
  const bulkEditColumn = $derived(
    bulkEditAllCols.find((c) => c.key === resolvedBulkEditKey) ?? null,
  );
  const bulkEditCustomDef = $derived(
    bulkEditColumn ? (customDefinition(bulkEditColumn.key) ?? null) : null,
  );
  const showBulkTags = $derived(!!tagScope && !!tagsOf);
  // ── Pipeline: search → column filters → advanced tree → sort ────────────
  // Server mode: the caller already applied search/filter/sort/page — `data`
  // IS the view. Re-deriving here would double-apply the local pipeline on
  // top of an already-scoped page (and silently reorder an already-sorted one).
  // `advanced` is likewise IGNORED in server mode (ledger #1: no server-side
  // parser for the rule tree yet) — the "+ Filter" menu hides "Add advanced
  // filter" there too, so a server table can never even populate it.
  const view = $derived.by(() => {
    if (server) return data;
    const q = search.trim().toLowerCase();
    let list = data;
    if (q) list = list.filter((row) => rowText(row).toLowerCase().includes(q));
    for (const c of columns) {
      const value = filters[c.key];
      if (!isFilterActive(value)) continue;
      // `?? ''` keeps the pre-2026-09-28 behavior where a null value matched an
      // empty-string option instead of dropping out of every bucket.
      const match = c.filter?.match ?? ((row: T) => acc(c)(row) ?? '');
      list = list.filter((row) => matchesFilter(value, match(row)));
    }
    if (advanced) {
      const group = advanced;
      list = list.filter((row) => matchesGroup(group, row, matchOf));
    }
    // Multi-sort applies in precedence order: the first entry decides, later
    // entries only break its ties.
    const active = sort
      .map((s) => ({ col: byKey.get(s.key), dir: s.dir }))
      .filter((s): s is { col: DataColumn<T>; dir: 'asc' | 'desc' } => !!s.col);
    if (active.length) {
      list = [...list].sort((a, b) => {
        for (const { col, dir } of active) {
          const cmp = col.sortFn ?? ((x: T, y: T) => defaultCmp(acc(col)(x), acc(col)(y)));
          const result = (dir === 'asc' ? 1 : -1) * cmp(a, b);
          if (result !== 0) return result;
        }
        return 0;
      });
    }
    return list;
  });
  let rowSelectionMode = $state<RowSelectionMode>('projection');
  let selectionGeneration = 0;
  const currentRowIds = $derived(view.map(getRowId));
  const visibleSelectedRows = $derived(view.filter((row) => selectedIds.has(getRowId(row))));
  const visibleSelectedIds = $derived(visibleSelectedRows.map(getRowId));
  const selectionCounts = $derived(rowSelectionCounts(selectedIds, currentRowIds));
  const hasHiddenSelection = $derived(selectionCounts.hidden > 0);
  const showBulkBar = $derived(
    bulkOn &&
      selectedIds.size > 0 &&
      (!!bulkActions?.length || bulkEditAllCols.length > 0 || showBulkTags),
  );

  function resetBulkEditDraft() {
    bulkEditValue = '';
    bulkEditOptions = [];
  }

  async function applyBulkEditBuiltin(column: DataColumn<T>) {
    const persist = onSaveRow;
    if (!persist) return;
    const rows = visibleSelectedRows;
    const jobs = bulkEditJobs(rows, column.key, bulkEditValue).map(({ row, changes }) => ({
      id: getRowId(row),
      row,
      changes,
    }));
    if (!jobs.length) return;
    const retainUnsent = jobs.map((j) => saves.prepareAdmissionFailure(j.id, j.changes));
    const execute = async (context?: CommandContext): Promise<CommandOutcome<RowOutcome[]>> => {
      const results = await Promise.all(
        jobs.map((j) =>
          saves.save(
            j.id,
            j.row,
            canonicalDraft({ row: j.row, id: j.id }),
            j.changes,
            persist,
            context ? { ...context, acknowledge: () => {} } : undefined,
          ),
        ),
      );
      return completeRowSaves(results, onSaveComplete, context);
    };
    const outcome = await runDraftCommand(actionRuntime, 'table.bulkEdit', execute, () => {
      for (const retain of retainUnsent) retain();
    });
    if (outcome.status === 'succeeded' || outcome.status === 'committed-refreshing') {
      toastSuccess(m.data_table_bulk_edit_done({ n: jobs.length }));
      resetBulkEditDraft();
    } else if (outcome.status === 'partial') {
      const ok = outcome.value.filter(
        (r) => r.status === 'succeeded' || r.status === 'committed-refreshing',
      ).length;
      toastError(m.data_table_bulk_edit_partial({ ok, failed: jobs.length - ok }));
    } else {
      toastError(m.data_table_bulk_edit_failed());
    }
  }

  function parseCustomBulkValue(definition: CustomPropertyDefinition): CustomPropertyValue {
    if (definition.type === 'number') return bulkEditValue === '' ? null : Number(bulkEditValue);
    if (definition.type === 'boolean')
      return bulkEditValue === '' ? null : bulkEditValue === 'true';
    if (definition.type === 'select') return bulkEditOptions[0] ?? null;
    if (definition.type === 'multi_select') return bulkEditOptions;
    if (definition.rules.type === 'date')
      return customPropertyDateValue(bulkEditValue, dateRuleOptions(definition.rules).includeTime);
    return bulkEditValue === '' ? null : bulkEditValue;
  }

  async function applyBulkEditCustom(definition: CustomPropertyDefinition) {
    if (!customProperties || !customBundle || !valueActions) return;
    const valid = validateCustomPropertyValue(definition.rules, parseCustomBulkValue(definition));
    if (!valid.ok) {
      toastError(m.custom_columns_invalid_value());
      return;
    }
    const rows = visibleSelectedRows;
    const plan = planCustomBulkEdit(
      rows,
      (r) => customProperties?.recordId(r),
      customBundle.recordAccess,
      (id) => customBundle?.values[id]?.[definition.id]?.version ?? 0,
    );
    if (!plan.eligible.length) {
      toastError(m.data_table_bulk_edit_failed());
      return;
    }
    const results = await Promise.allSettled(
      plan.eligible.map((t) => valueActions.save(definition, t.recordId, valid.value, t.version)),
    );
    for (const [i, r] of results.entries()) {
      if (r.status === 'fulfilled') confirmCustomCell(plan.eligible[i]!.recordId, r.value.cell);
    }
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const skipped = plan.skipped + (plan.eligible.length - ok);
    if (skipped > 0) {
      toastError(m.data_table_bulk_edit_done_skipped({ ok, skipped }));
    } else {
      toastSuccess(m.data_table_bulk_edit_done({ n: ok }));
    }
    resetBulkEditDraft();
  }

  async function applyBulkEdit() {
    const column = bulkEditColumn;
    if (!column || bulkEditApplying || hasHiddenSelection) return;
    bulkEditApplying = true;
    try {
      if (bulkEditCustomDef) await applyBulkEditCustom(bulkEditCustomDef);
      else await applyBulkEditBuiltin(column);
    } finally {
      bulkEditApplying = false;
    }
  }

  // ── Floating bulk bar: "Tags" (add/remove across the selection) ──────────
  let bulkTagRegistry = $state<CalTag[]>([]);
  let bulkTagRegistryLoaded = $state(false);
  let bulkTagRegistryGeneration = 0;
  let bulkTagRegistryScope: TagScope | undefined;
  let bulkTagAdd = $state<Set<string>>(new Set());
  let bulkTagRemove = $state<Set<string>>(new Set());
  let bulkTagRetryOps = $state<TagBulkOperation[] | null>(null);
  let bulkTagRefreshFailed = $state(false);
  let bulkTagsApplying = $state(false);
  let bulkTagGeneration = 0;
  const bulkTagRowIds = $derived(
    showBulkTags ? visibleSelectedRows.map((row) => tagsOf!(row)) : [],
  );
  const bulkTagSelected = $derived(
    new Set(
      bulkTagRegistry
        .map((t) => t.id)
        .filter(
          (id) =>
            bulkTagAdd.has(id) ||
            (tagBulkState(bulkTagRowIds, id) === 'all' && !bulkTagRemove.has(id)),
        ),
    ),
  );
  function toggleBulkTag(id: string) {
    if (bulkTagRetryOps) return;
    if (bulkTagAdd.has(id)) {
      bulkTagAdd = new Set([...bulkTagAdd].filter((v) => v !== id));
      return;
    }
    if (bulkTagRemove.has(id)) {
      bulkTagRemove = new Set([...bulkTagRemove].filter((v) => v !== id));
      return;
    }
    if (tagBulkIntent(tagBulkState(bulkTagRowIds, id)) === 'remove') {
      bulkTagRemove = new Set([...bulkTagRemove, id]);
    } else {
      bulkTagAdd = new Set([...bulkTagAdd, id]);
    }
  }
  async function loadBulkTagRegistry(): Promise<CalTag[]> {
    if (!tagScope) return [];
    const res = await fetch(`/api/tags?scope=${tagScope}`);
    if (!res.ok) throw new Error(String(res.status));
    return ((await res.json()) as { tags: CalTag[] }).tags;
  }
  $effect(() => {
    const scope = tagScope;
    if (scope === bulkTagRegistryScope) return;
    bulkTagRegistryScope = scope;
    resetBulkTagRegistry();
    resetBulkTagDraft();
  });
  $effect(() => {
    if (!showBulkTags || bulkTagRegistryLoaded) return;
    const generation = bulkTagRegistryGeneration;
    const scope = tagScope;
    bulkTagRegistryLoaded = true;
    void loadBulkTagRegistry()
      .then((tags) => {
        if (generation === bulkTagRegistryGeneration && scope === tagScope) bulkTagRegistry = tags;
      })
      .catch(() => {
        if (generation === bulkTagRegistryGeneration && scope === tagScope)
          bulkTagRegistryLoaded = false;
      });
  });
  async function applyBulkTags() {
    if (
      !tagScope ||
      bulkTagsApplying ||
      hasHiddenSelection ||
      (!bulkTagRetryOps && !bulkTagAdd.size && !bulkTagRemove.size)
    )
      return;
    const generation = bulkTagGeneration;
    const scope = tagScope;
    const selectedSnapshot = [...visibleSelectedIds];
    const retrySnapshot = bulkTagRetryOps ? [...bulkTagRetryOps] : null;
    const addSnapshot = [...bulkTagAdd];
    const removeSnapshot = [...bulkTagRemove];
    bulkTagsApplying = true;
    try {
      const outcome = retrySnapshot
        ? await retryTagBulkOperations(scope, retrySnapshot)
        : await bulkLinkTags(scope, selectedSnapshot, addSnapshot, removeSnapshot);
      const stale = generation !== bulkTagGeneration || scope !== tagScope;
      if (stale) {
        if (outcome.completed.length) {
          try {
            await onSaveComplete?.();
          } catch {
            toastError(m.asyncAction_refreshing());
          }
        }
        return;
      }
      if (outcome.status === 'succeeded') {
        resetBulkTagDraft();
        bulkTagRefreshFailed = outcome.warning?.code === 'committed-refresh-failed';
        if (bulkTagRefreshFailed) toastWarning(m.asyncAction_refreshing());
        else toastSuccess(m.data_table_bulk_tags_done({ n: selectedSnapshot.length }));
        try {
          await onSaveComplete?.();
        } catch {
          toastError(m.asyncAction_refreshing());
        }
        return;
      }
      bulkTagRetryOps = outcome.pending;
      bulkTagRefreshFailed = outcome.warning?.code === 'committed-refresh-failed';
      toastError(
        outcome.status === 'partial'
          ? m.asyncAction_partial()
          : outcome.status === 'unknown'
            ? m.asyncAction_unknown()
            : m.data_table_bulk_tags_failed(),
      );
      if (outcome.completed.length) {
        try {
          await onSaveComplete?.();
        } catch {
          toastError(m.asyncAction_refreshing());
        }
      }
    } catch {
      toastError(m.data_table_bulk_tags_failed());
    } finally {
      bulkTagsApplying = false;
    }
  }

  function resetBulkTagDraft() {
    bulkTagGeneration += 1;
    bulkTagAdd = new Set();
    bulkTagRemove = new Set();
    bulkTagRetryOps = null;
    bulkTagRefreshFailed = false;
  }

  function resetBulkTagRegistry() {
    bulkTagRegistryGeneration += 1;
    bulkTagRegistry = [];
    bulkTagRegistryLoaded = false;
  }

  function confirmCustomCell(recordId: string, cell: CustomPropertyValueCell) {
    if (!customBundle) return;
    customBundle = {
      ...customBundle,
      values: {
        ...customBundle.values,
        [recordId]: { ...customBundle.values[recordId], [cell.propertyId]: cell },
      },
    };
  }

  function changeCustomDefinition(definition: CustomPropertyDefinition) {
    customManagerDefinitions = customManagerDefinitions.some((entry) => entry.id === definition.id)
      ? customManagerDefinitions.map((entry) => (entry.id === definition.id ? definition : entry))
      : [...customManagerDefinitions, definition];
    if (!customBundle) return;
    customBundle = {
      ...customBundle,
      definitions: definition.archivedAt
        ? customBundle.definitions.filter((entry) => entry.id !== definition.id)
        : customBundle.definitions.some((entry) => entry.id === definition.id)
          ? customBundle.definitions.map((entry) =>
              entry.id === definition.id ? definition : entry,
            )
          : [...customBundle.definitions, definition],
    };
    void refreshCustomProjection();
  }

  async function refreshCustomProjection() {
    if (!tableId || !customProperties || !customBundle) return;
    const scope = customProperties.scopeKey;
    customProjectionFailed = false;
    const recordIds = [
      ...new Set(data.map(customProperties.recordId).filter((id): id is string => !!id)),
    ];
    try {
      const batches: CustomPropertyBundle[] = [];
      for (let index = 0; index < recordIds.length; index += CUSTOM_PROPERTY_QUERY_RECORDS_MAX) {
        batches.push(
          await loadCustomPropertyBundle(
            tableId as CustomPropertyTableId,
            recordIds.slice(index, index + CUSTOM_PROPERTY_QUERY_RECORDS_MAX),
          ),
        );
      }
      if (customProperties.scopeKey !== scope || customScopeKey !== scope) return;
      const refreshed = batches[0] ?? customBundle;
      customBundle = {
        ...refreshed,
        values: Object.assign({}, ...batches.map((bundle) => bundle.values)),
        recordAccess: Object.assign({}, ...batches.map((bundle) => bundle.recordAccess)),
      };
      customManagerDefinitions = customManagerDefinitions.map(
        (entry) => refreshed.definitions.find((definition) => definition.id === entry.id) ?? entry,
      );
      await customProperties.onrefresh?.();
    } catch {
      if (customProperties.scopeKey === scope && customScopeKey === scope) {
        customProjectionFailed = true;
      }
    }
  }

  async function openCustomManager(selectedId: string | null = null, create = false) {
    if (!tableId || !customEnabled) return;
    customManagerSelectedId = selectedId;
    customManagerCreate = create;
    customManagerOpen = true;
    if (customDefinitionsLoaded) return;
    const scope = customProperties?.scopeKey;
    customDefinitionsLoadFailed = false;
    try {
      const result = await loadCustomPropertyDefinitions(tableId as CustomPropertyTableId);
      if (!scope || customProperties?.scopeKey !== scope || customScopeKey !== scope) return;
      customManagerDefinitions = result.definitions;
      customDefinitionsLoaded = true;
      customDefinitionsLoadFailed = false;
    } catch {
      if (scope && customProperties?.scopeKey === scope && customScopeKey === scope) {
        customDefinitionsLoadFailed = true;
      }
    }
  }
  const expandEnabled = $derived(!!getSubRows || !!expandedContent);

  // ── Persisted layout: visibility, order, widths, wrap, aggregates ─────────
  // svelte-ignore state_referenced_locally
  let hidden = $state<Set<string>>(
    new Set(
      columns.filter((c) => cfg?.fields.get(c.key)?.hidden ?? c.defaultHidden).map((c) => c.key),
    ),
  );
  // svelte-ignore state_referenced_locally
  let order = $state<string[]>(columns.map((c) => c.key));
  let widths = $state<Record<string, number>>({});
  let wrap = $state<Set<string>>(new Set());
  // Per-column aggregates are NON-exclusive: a value column can show sum + avg +
  // count at once, each as its own icon-prefixed line in the header.
  let aggregates = $state<Record<string, AggMode[]>>(untrack(() => initialAggregates) ?? {});
  let colMenuOpen = $state(false);
  let colMenuRoot = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const keys = columns.map((c) => c.key);
    untrack(() => {
      const kept = order.filter((k) => keys.includes(k));
      const added = keys.filter((k) => !kept.includes(k));
      if (kept.length !== order.length || added.length) order = [...kept, ...added];
    });
  });

  const layoutOwner = $derived(preferenceOwner());
  const layoutStorageKey = $derived(
    storageKey ? preferenceKey(`dt:${storageKey}`, layoutOwner) : null,
  );
  let loadedLayoutKey = $state<string | null>(null);
  let loadedLayoutOwner = $state<string | null>(null);
  $effect(() => {
    const key = layoutStorageKey;
    const currentOwner = layoutOwner;
    untrack(() => {
      loadedLayoutKey = key;
      loadedLayoutOwner = currentOwner;
      const keys = columns.map((c) => c.key);
      hidden = new Set(
        columns.filter((c) => cfg?.fields.get(c.key)?.hidden ?? c.defaultHidden).map((c) => c.key),
      );
      order = keys;
      widths = {};
      wrap = new Set();
      aggregates = initialAggregates ?? {};
      if (!browser || !key) return;
      try {
        const raw = localStorage.getItem(key);
        const value = raw ? layoutRecord(JSON.parse(raw)) : null;
        if (!value) return;
        if (Array.isArray(value.hidden)) hidden = new Set(catalogIds(value.hidden, keys));
        const kept = catalogIds(value.order, keys);
        order = [...kept, ...keys.filter((id) => !kept.includes(id))];
        if (value.widths && typeof value.widths === 'object' && !Array.isArray(value.widths))
          widths = Object.fromEntries(
            Object.entries(value.widths)
              .filter(
                ([id, width]) =>
                  keys.includes(id) && typeof width === 'number' && Number.isFinite(width),
              )
              .map(([id, width]) => [
                id,
                Math.max(64, Math.min(1200, Math.round(width as number))),
              ]),
          );
        wrap = new Set(catalogIds(value.wrap, keys));
        if (
          value.aggregates &&
          typeof value.aggregates === 'object' &&
          !Array.isArray(value.aggregates)
        )
          aggregates = Object.fromEntries(
            Object.entries(value.aggregates)
              .filter(([id]) => keys.includes(id))
              .map(([id, modes]) => [
                id,
                [
                  ...new Set(
                    (Array.isArray(modes) ? modes : [modes]).filter((mode): mode is AggMode =>
                      ['sum', 'avg', 'count'].includes(mode),
                    ),
                  ),
                ],
              ]),
          );
      } catch {
        /* Invalid/blocked optional storage falls back to the current catalog. */
      }
    });
  });
  function persist() {
    if (
      !browser ||
      !storageKey ||
      loadedLayoutKey !== layoutStorageKey ||
      loadedLayoutOwner !== layoutOwner
    )
      return;
    try {
      if (!layoutStorageKey) {
        toastWarning(m.design_local_only());
        return;
      }
      localStorage.setItem(
        layoutStorageKey,
        JSON.stringify({
          version: 1,
          hidden: [...hidden],
          order,
          widths,
          wrap: [...wrap],
          aggregates,
        }),
      );
    } catch {
      toastWarning(m.design_local_only());
    }
  }

  const byKey = $derived(new Map(columns.map((c) => [c.key, c])));
  const orderedColumns = $derived(
    order.map((k) => byKey.get(k)).filter((c): c is DataColumn<T> => !!c),
  );
  const visibleColumns = $derived(orderedColumns.filter((c) => !hidden.has(c.key)));

  function toggleHidden(key: string) {
    const next = new Set(hidden);
    next.has(key) ? next.delete(key) : next.add(key);
    hidden = next;
    persist();
  }

  // ── Column widths (fixed layout → resizing one column never moves the rest;
  //    the table grows past the viewport and scrolls horizontally) ──────────
  function defaultWidth(c: DataColumn<T>, first: boolean): number {
    if (c.width) return c.width;
    if (first) return 220;
    if (c.align === 'right') return 120;
    return 160;
  }
  const dataWidth = (c: DataColumn<T>, i: number) => widths[c.key] ?? defaultWidth(c, i === 0);
  const SEL_W = 40,
    EXP_W = 38;
  // A `fill` column absorbs leftover width, so the trailing spacer col/cells are dropped.
  const hasFill = $derived(visibleColumns.some((c) => c.fill));
  /** Trailing sticky actions column, when `rowActions` is passed. */
  const ACT_W = $derived(rowActionsWidth);
  /** Trailing add-column affordance (Notion-style): NOT sticky, scrolls with
   *  the last data column, always the table's true last column. */
  const ADD_COL_W = 120;
  /** `left` for each frozen leading data column — cumulative over the gutters
   *  and the frozen columns before it (fixed table layout makes this exact). */
  const stickyLefts = $derived.by(() => {
    if (stickyCount <= 0) return [] as number[];
    let offset = (selectable ? SEL_W : 0) + (expandEnabled ? EXP_W : 0);
    const out: number[] = [];
    for (let i = 0; i < Math.min(stickyCount, visibleColumns.length); i++) {
      out.push(offset);
      offset += dataWidth(visibleColumns[i], i);
    }
    return out;
  });
  const hasStickyCells = $derived(stickyLefts.length > 0 || !!rowActions);

  // ── Column reorder ───────────────────────────────────────────────────────
  function moveColumn(key: string, targetKey: string, side: 'before' | 'after') {
    if (key === targetKey) return;
    const next = order.filter((k) => k !== key);
    let idx = next.indexOf(targetKey);
    if (idx < 0) return;
    if (side === 'after') idx += 1;
    next.splice(idx, 0, key);
    order = next;
    persist();
  }

  // Header drag-reorder: pointer-based, horizontal-only. The header AND its
  // column cells translate with the cursor; a drop indicator marks the gap.
  let theadEl: HTMLTableSectionElement | null = $state(null);
  let tableEl: HTMLTableElement | null = $state(null);
  let hdrDrag = $state<{ key: string; startX: number; dx: number; active: boolean } | null>(null);
  let dropTarget = $state<{ key: string; side: 'before' | 'after' } | null>(null);

  function onHeaderPointerDown(c: DataColumn<T>, e: PointerEvent) {
    if (!reorderOn || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.dt-resize')) return;
    hdrDrag = { key: c.key, startX: e.clientX, dx: 0, active: false };
    window.addEventListener('pointermove', onHeaderPointerMove);
    window.addEventListener('pointerup', onHeaderPointerUp);
  }
  function onHeaderPointerMove(e: PointerEvent) {
    if (!hdrDrag) return;
    const dx = e.clientX - hdrDrag.startX;
    if (!hdrDrag.active && Math.abs(dx) < 4) return;
    hdrDrag = { ...hdrDrag, dx, active: true };
    // Scan the OTHER headers (skip the dragged one — its rect follows the
    // cursor, which would otherwise block rightward drops).
    const ths = theadEl?.querySelectorAll<HTMLElement>('th[data-col]');
    let target: { key: string; side: 'before' | 'after' } | null = null;
    if (ths) {
      for (const th of ths) {
        const key = th.dataset.col!;
        if (key === hdrDrag.key) continue;
        const r = th.getBoundingClientRect();
        if (e.clientX < r.left) {
          if (!target) target = { key, side: 'before' };
          break;
        }
        target = { key, side: e.clientX < r.left + r.width / 2 ? 'before' : 'after' };
        if (e.clientX <= r.right) break;
      }
    }
    dropTarget = target;
  }
  function onHeaderPointerUp() {
    window.removeEventListener('pointermove', onHeaderPointerMove);
    window.removeEventListener('pointerup', onHeaderPointerUp);
    const drag = hdrDrag;
    const drop = dropTarget;
    hdrDrag = null;
    dropTarget = null;
    if (drag?.active) {
      const swallow = (ev: Event) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
      if (drop) moveColumn(drag.key, drop.key, drop.side);
    }
  }

  // ── Column resize ─────────────────────────────────────────────────────────
  let resizeKey = $state<string | null>(null);
  function onResizeDown(c: DataColumn<T>, i: number, e: PointerEvent) {
    e.stopPropagation();
    e.preventDefault();
    const startW = dataWidth(c, i);
    const startX = e.clientX;
    resizeKey = c.key;
    const move = (ev: PointerEvent) => {
      widths = {
        ...widths,
        [c.key]: Math.min(1200, Math.max(64, Math.round(startW + (ev.clientX - startX)))),
      };
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      resizeKey = null;
      persist();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }
  // Double-click the resize handle → fit the column to its content. Measuring
  // the live cells' scrollWidth doesn't work: when a custom cell's INNER
  // wrapper clips for itself (e.g. a `truncate` div sized by the td), the
  // td's scrollWidth is capped near its current width, so every dblclick only
  // crept a few px wider — forever. Instead, clone each mounted cell's content
  // into an unconstrained shrink-to-fit probe, take the widest natural width,
  // and pin the column to it (+ the cell's own padding). Idempotent: the probe
  // is independent of the current column width, so a second dblclick re-measures
  // to the same value. Only mounted cells are measurable (virtualized rows
  // off-screen aren't in the DOM) — pre-existing behavior.
  function autoFitColumn(c: DataColumn<T>, e: MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
    if (!tableEl) return;
    const cells = tableEl.querySelectorAll<HTMLElement>(`[data-col="${CSS.escape(c.key)}"]`);
    if (!cells.length) return;
    const probe = document.createElement('div');
    probe.style.cssText =
      'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;width:max-content;white-space:nowrap;';
    tableEl.parentElement?.appendChild(probe);
    let max = 0;
    for (const cell of cells) {
      const cs = getComputedStyle(cell);
      probe.style.font = cs.font; // clones lose the table's inherited typography
      probe.replaceChildren(...[...cell.childNodes].map((n) => n.cloneNode(true)));
      const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      max = Math.max(max, probe.getBoundingClientRect().width + pad);
    }
    probe.remove();
    if (max > 0) {
      widths = { ...widths, [c.key]: Math.min(640, Math.max(64, Math.ceil(max) + 2)) };
      persist();
    }
  }

  // ── Menu drag-reorder (drag a column row up/down; reflects table order) ────
  let menuDragKey = $state<string | null>(null);
  function onMenuDrop(targetKey: string) {
    if (menuDragKey && menuDragKey !== targetKey) {
      const from = order.indexOf(menuDragKey);
      const to = order.indexOf(targetKey);
      if (from > -1 && to > -1) moveColumn(menuDragKey, targetKey, from < to ? 'after' : 'before');
    }
    menuDragKey = null;
  }

  let rowMenu = $state<{ row: T; x: number; y: number; anchor: HTMLElement } | null>(null);
  function actionsForRow(row: T): RecordAction[] {
    const href = titleColumn?.href(row);
    const explicit = rowContextMenu?.(row) ?? [];
    const open: RecordAction[] = href
      ? OPEN_MODES.map((mode) => ({
          id: `open:${mode}`,
          label: OPEN_MODE_LABEL[mode](),
          icon: ArrowUpRight,
          run: () => openRecord(href, mode),
        }))
      : onRowClick
        ? [
            {
              id: 'open',
              label: m.data_table_open(),
              icon: ArrowUpRight,
              run: () => onRowClick(row),
            },
          ]
        : [];
    return [...open, ...explicit];
  }
  function openRowMenu(row: T, event: MouseEvent | KeyboardEvent, anchor: HTMLElement) {
    if (
      event.defaultPrevented ||
      (event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')
    )
      return;
    if (!actionsForRow(row).length) return;
    event.preventDefault();
    event.stopPropagation();
    closeCtx();
    const rect = anchor.getBoundingClientRect();
    rowMenu = {
      row,
      anchor,
      x: event instanceof MouseEvent ? event.clientX : rect.left,
      y: event instanceof MouseEvent ? event.clientY : rect.top,
    };
  }
  function closeRowMenu() {
    const anchor = rowMenu?.anchor;
    rowMenu = null;
    if (anchor?.isConnected && anchor.tabIndex >= 0) anchor.focus({ preventScroll: true });
    else wrapperEl?.focus({ preventScroll: true });
  }
  function rowMenuKey(event: KeyboardEvent) {
    if (!(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
    const row = view[sel?.a.r ?? focusedIndex];
    if (row && wrapperEl) openRowMenu(row, event, wrapperEl);
  }

  // ── Header context menu (wrap / sort / Filter▸ / Aggregate▸) ──────────────
  let ctxMenu = $state<{ key: string; x: number; y: number; flip: boolean } | null>(null);
  let ctxMenuRoot = $state<HTMLDivElement | null>(null);
  /** Which nested flyout is open (hover or click), or `null` for none. Reset
   *  whenever the parent menu closes. */
  let ctxSub = $state<'filter' | 'aggregate' | null>(null);
  function openCtx(c: DataColumn<T>, e: MouseEvent) {
    e.preventDefault();
    // A submenu flyout is ~12rem wide, same as the parent — flip it to the
    // LEFT of the parent row instead of off the right edge of the viewport.
    const flip = browser && e.clientX + 192 * 2 > window.innerWidth;
    ctxMenu = { key: c.key, x: e.clientX, y: e.clientY, flip };
    ctxSub = null;
  }
  function closeCtx() {
    ctxMenu = null;
    ctxSub = null;
  }
  // Outside-pointerdown + Escape dismissal for the column menu and the header
  // context menu — see the "no fixed backdrop" note on `.col-wrap` above.
  function onDocPointerDown(e: PointerEvent) {
    const t = e.target as Node;
    if (colMenuOpen && colMenuRoot && !colMenuRoot.contains(t)) colMenuOpen = false;
    if (ctxMenu && ctxMenuRoot && !ctxMenuRoot.contains(t)) closeCtx();
  }
  function onDocKeydown(e: KeyboardEvent) {
    if (wrapperEl?.contains(e.target as Node)) rowMenuKey(e);
    if (e.key !== 'Escape') return;
    if (colMenuOpen) colMenuOpen = false;
    if (ctxMenu) closeCtx();
  }
  // A right-click elsewhere while the ctx menu is open closes it — UNLESS the
  // click is on another header cell (which opens its OWN ctx menu via
  // `openCtx`; closing here too would immediately clobber that new one).
  function onDocContextMenu(e: MouseEvent) {
    if (!ctxMenu) return;
    const t = e.target as HTMLElement;
    if (ctxMenuRoot?.contains(t)) return;
    if (t.closest('th.dt-th')) return;
    closeCtx();
  }
  function toggleWrap(key: string) {
    const next = new Set(wrap);
    next.has(key) ? next.delete(key) : next.add(key);
    wrap = next;
    persist();
  }
  function toggleAggregate(key: string, mode: AggMode) {
    const cur = aggregates[key] ?? [];
    const has = cur.includes(mode);
    const nextList = has ? cur.filter((x) => x !== mode) : [...cur, mode];
    const next = { ...aggregates };
    if (nextList.length) next[key] = nextList;
    else delete next[key];
    aggregates = next;
    persist();
  }
  // Auto-detect numeric columns by sampling.
  const numericKeys = $derived.by(() => {
    const set = new Set<string>();
    for (const c of columns) {
      if (c.numeric) {
        set.add(c.key);
        continue;
      }
      for (let i = 0; i < Math.min(data.length, 25); i++) {
        const v = acc(c)(data[i]);
        if (v == null || v === '') continue;
        if (typeof v === 'number' && Number.isFinite(v)) set.add(c.key);
        break;
      }
    }
    return set;
  });
  /** The aggregate as a NUMBER (what `footerCell` receives); `null` when there
   *  is nothing to aggregate. */
  function aggRaw(c: DataColumn<T>, mode: AggMode): number | null {
    if (mode === 'count') return view.length;
    const nums = view.map((r) => Number(acc(c)(r))).filter((n) => Number.isFinite(n));
    if (!nums.length) return null;
    const sum = nums.reduce((a, b) => a + b, 0);
    return mode === 'sum' ? sum : sum / nums.length;
  }
  function aggOne(c: DataColumn<T>, mode: AggMode): string {
    const out = aggRaw(c, mode);
    if (out === null) return '—';
    if (mode === 'count') return out.toLocaleString(appLocale());
    // A money column's aggregate is money too — never a bare number.
    if (c.money) return formatMoney(out, typeof c.money === 'string' ? c.money : 'PEN');
    return out.toLocaleString(appLocale(), { maximumFractionDigits: 2 });
  }
  // All active aggregates for a column, in a stable order, with their values.
  const AGG_ORDER: AggMode[] = ['sum', 'avg', 'count'];
  function aggList(c: DataColumn<T>): { mode: AggMode; value: string; raw: number | null }[] {
    const active = aggregates[c.key];
    if (!active?.length) return [];
    return AGG_ORDER.filter((mode) => active.includes(mode)).map((mode) => ({
      mode,
      value: aggOne(c, mode),
      raw: aggRaw(c, mode),
    }));
  }

  // ── Search ───────────────────────────────────────────────────────────────
  const rowText = (row: T) =>
    searchFields ? searchFields(row) : columns.map((c) => String(acc(c)(row) ?? '')).join(' ');

  // ── Column filters (one FilterValue per filterable column) ────────────────
  // `enum` (a value multi-select) is the default kind and the only one the table
  // shipped before; `text`/`number`/`date` render inputs in the same popover.
  function requery() {
    if (!server) return;
    clearSelectionForQuery(false);
    serverPage = 1;
    lastInfiniteRequest = 0;
    emitServerQuery();
  }
  function filterSet(key: string): Set<string> {
    const value = filters[key];
    return value?.kind === 'enum' ? new Set(value.values) : new Set();
  }
  /** An inert value is DELETED, so `filters` only ever holds live selections. */
  function setFilterValue(key: string, value: FilterValue | null) {
    const next = { ...filters };
    if (!value || !isFilterActive(value)) delete next[key];
    else next[key] = value;
    filters = next;
    requery();
  }
  function setFilter(key: string, s: Set<string>) {
    setFilterValue(key, { kind: 'enum', values: [...s] });
  }
  /** Chip keys shown even while inert (just picked from the "+ Filter" menu,
   *  operand not entered yet) — normal chip visibility is `isFilterActive`. */
  let openChips = $state<string[]>([]);
  /** Per-chip popover open flag, keyed by column key (bound into by each
   *  `FilterChip` instance's `bind:open`). */
  let chipOpenState = $state<Record<string, boolean>>({});
  let advancedOpen = $state(false);

  function clearFilters() {
    filters = {};
    advanced = null;
    openChips = [];
    chipOpenState = {};
    requery();
  }
  const filterKindOf = (c: DataColumn<T>): FilterKind => columnFilterKind(c);
  /** Enum option list for the chip / advanced builder (shared with pages that
   *  filter a second view of the same rows — `filter-columns.ts`). */
  const enumOptionsOf = (c: DataColumn<T>) => columnEnumOptions(c, data);
  /** Column metadata for the "+ Filter" menu, chips, and advanced builder. */
  const filterColumnsMeta = $derived.by((): FilterColumnMeta[] =>
    filterColumnMetas(columns, data, colLabel),
  );
  /** Resolves a column key to its match function for `matchesGroup` — an
   *  unknown key is inert, never hiding rows. */
  function matchOf(key: string): ((row: unknown) => unknown) | null {
    const c = byKey.get(key);
    if (!c) return null;
    const fn = c.filter?.match ?? acc(c);
    return (row: unknown) => fn(row as T);
  }
  function pickFilter(key: string) {
    if (!openChips.includes(key)) openChips = [...openChips, key];
    chipOpenState = { ...chipOpenState, [key]: true };
    // A yes/no filter has no operand to enter: its chip already reads "Checked",
    // so picking it must apply it, or the chip shows a filter that is not active.
    const c = byKey.get(key);
    if (c && !filters[key] && filterKindOf(c) === 'boolean') {
      setFilterValue(key, emptyFilter('boolean'));
    }
  }
  /** Header context menu's Filter▸ submenu: seed the column's filter value
   *  with a specific operator preselected (instead of the kind's default) and
   *  open its chip — used when the row picked isn't the plain "Filter…" one. */
  function pickFilterOp(key: string, kind: FilterKind, op: string) {
    filters = { ...filters, [key]: { ...emptyFilter(kind), op } as FilterValue };
    pickFilter(key);
  }
  function removeChip(key: string) {
    setFilterValue(key, null);
    openChips = openChips.filter((k) => k !== key);
    if (key in chipOpenState) {
      const next = { ...chipOpenState };
      delete next[key];
      chipOpenState = next;
    }
  }
  function openAdvanced() {
    const first = filterColumnsMeta[0];
    if (!first) return;
    advanced = { id: newId(), logic: 'and', items: [emptyRule(first.key, first.kind)] };
    advancedOpen = true;
  }
  const advancedActive = $derived(!!advanced && advanced.items.length > 0);
  /** Only shown when the caller declared at least one filterable column and
   *  the table isn't a `plain`-variant embed. */
  const filterBarOn = $derived(filterBar ?? chromeOn('filter', fullVariant));

  // ── Sort (multi-column; one entry = the historical single sort) ────────────
  const sortOf = (key: string) => sort.find((s) => s.key === key) ?? null;
  /** The primary sort — what a single-key server API and header arrows read. */
  const primarySort = $derived(sort[0] ?? null);
  function applySort(next: { key: string; dir: 'asc' | 'desc' }[]) {
    // Over the cap the OLDEST sort is dropped, so the newest click always lands.
    const cap = Math.max(1, Math.trunc(maxSort));
    sort = next.length > cap ? next.slice(next.length - cap) : next;
    requery();
    const last = sort.at(-1);
    const col = last && columns.find((c) => c.key === last.key);
    announce(
      !last || !col
        ? m.data_table_sort_cleared()
        : last.dir === 'asc'
          ? m.data_table_sorted_asc({ column: colLabel(col) })
          : m.data_table_sorted_desc({ column: colLabel(col) }),
    );
  }
  function setSort(c: DataColumn<T>, dir: 'asc' | 'desc', append = false) {
    if (c.sortable === false) return;
    if (!append || maxSort <= 1) {
      applySort([{ key: c.key, dir }]);
      return;
    }
    const at = sort.findIndex((s) => s.key === c.key);
    if (at < 0) {
      applySort([...sort, { key: c.key, dir }]);
      return;
    }
    const next = [...sort];
    next[at] = { key: c.key, dir };
    applySort(next);
  }
  function toggleSort(c: DataColumn<T>, append = false) {
    if (c.sortable === false) return;
    const current = sortOf(c.key);
    setSort(
      c,
      current ? (current.dir === 'asc' ? 'desc' : 'asc') : c.align === 'right' ? 'desc' : 'asc',
      append,
    );
  }

  // ── Server mode (opt-in, spec 2026-08-13 §S4) ────────────────────────────
  // The table renders `data` as-is and only ever asks the caller for the next
  // page via `onQuery` — it never filters/sorts/slices locally. `sortKey` /
  // `sortDir` / `filters` above are still tracked (for header arrows and the
  // enum-filter UI) but no longer feed `view`.
  //
  // + happy-dom crashes mounting ANY @minion-stack/ui Button.svelte instance
  // here (`Cannot read properties of null (reading 'Symbol(parentNode)')` in
  // Button.svelte's <svelte:element> insertion, node_modules/happy-dom's
  // `Node.nextSibling` getter) — confirmed independent of this diff (repro on
  // a bare column with no server mode at all). Separately, `view.length > 0`
  // rows never render in tests at all: `rowVirt` requires `browser` from
  // `$app/environment`, stubbed permanently `false` in
  // src/server/test-utils/env-stubs/app-environment.ts, so the `{:else if
  // rowVirt}` branch is always skipped with no `{:else}` fallback. Fixing
  // either is a repo-wide test-infra gap, not a DataTable-only fix — logged in
  // the meta-repo proposals ledger (2026-08-20-hub-datatable-server-mode-test-gap).
  // svelte-ignore state_referenced_locally
  let serverPage = $state(1);
  // svelte-ignore state_referenced_locally
  let serverPageSize = $state(server?.pageSize ?? data.length);
  function emitServerQuery() {
    if (!server) return;
    const live = Object.entries(filters).filter(([, value]) => isFilterActive(value));
    server.onQuery({
      search,
      sort: primarySort,
      sorts: [...sort],
      filters: Object.fromEntries(live.map(([k, value]) => [k, filterToParam(value)])),
      filterValues: Object.fromEntries(live),
      page: serverPage,
      pageSize: serverPageSize || data.length,
    });
  }
  function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
    let t: ReturnType<typeof setTimeout>;
    return (...a: A) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  }
  const emitSearchQuery = debounce(() => {
    clearSelectionForQuery(false);
    serverPage = 1;
    lastInfiniteRequest = 0;
    emitServerQuery();
  }, 300);
  function goToServerPage(p: number) {
    if (!server) return;
    clearSelectionForQuery(rowSelectionMode === 'all-matching');
    serverPage = Math.max(1, p);
    lastInfiniteRequest = 0;
    emitServerQuery();
  }
  // ── Infinite scroll (server.infinite) ────────────────────────────────────
  // Nearing the bottom requests the NEXT page once; the caller appends rows.
  // `lastInfiniteRequest` stops repeat requests while the fetch is in flight
  // and is reset by every path that returns to page 1 (search/filter/sort).
  let lastInfiniteRequest = 0;
  function maybeRequestNextPage() {
    if (!server?.infinite || server.loading || !wrapperEl) return;
    if (data.length >= (server.total ?? 0)) return;
    const el = wrapperEl;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 600) return;
    const next = Math.floor(data.length / serverPageCount) + 1;
    if (next <= 1 || next === lastInfiniteRequest) return;
    lastInfiniteRequest = next;
    serverPage = next;
    emitServerQuery();
  }
  const serverPageCount = $derived(serverPageSize || data.length || 1);
  const serverCanPrev = $derived(serverPage > 1);
  const serverCanNext = $derived(serverPage * serverPageCount < (server?.total ?? 0));
  const serverRangeStart = $derived(
    (server?.total ?? 0) === 0 ? 0 : (serverPage - 1) * serverPageCount + 1,
  );
  const serverRangeEnd = $derived(Math.min(serverPage * serverPageCount, server?.total ?? 0));
  function defaultCmp(a: unknown, b: unknown): number {
    if (a == null && b == null) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  }

  // A real filter (search text, a column filter, or the advanced tree) is
  // active — as opposed to the windowing that always caps the render count.
  // Only then is "showing N of M" meaningful; unfiltered, the count is just
  // the total row count.
  const anyColumnFilter = $derived(
    columns.some((c) => isFilterActive(filters[c.key])) || advancedActive,
  );
  const filterActive = $derived(search.trim().length > 0 || anyColumnFilter);
  // Content-keyed signatures: a bindable prop can be handed a fresh-but-equal
  // object on any re-render, and an IDENTITY check would then read as "the user
  // changed the query" and yank the scroll position back to the top.
  const sortSignature = $derived(sort.map((s) => `${s.key}:${s.dir}`).join(','));
  const filterSignature = $derived(
    Object.entries(filters)
      .filter(([, value]) => isFilterActive(value))
      .map(([key, value]) => `${key}=${filterToParam(value)}`)
      .sort()
      .join('&') + (advancedActive ? `|adv:${JSON.stringify(advanced)}` : ''),
  );
  /** One chip per column filter that is either live or was just picked from
   *  the "+ Filter" menu (`openChips` — shown while still inert so its
   *  popover has something to edit). */
  const filterChipList = $derived.by(() =>
    filterChips
      ? columns.flatMap((c) => {
          if (!isFilterActive(filters[c.key]) && !openChips.includes(c.key)) return [];
          return [{ key: c.key, col: c, kind: filterKindOf(c) }];
        })
      : [],
  );
  const chipBarShown = $derived(filterChipList.length > 0 || advancedActive || !!chips);

  // Seed caller-requested defaults once; the effect below handles later key changes
  // without converting user-controlled expand/collapse state into a derived value.
  // svelte-ignore state_referenced_locally
  // Keyed on the joined ids, not the array identity: the caller rebuilds this
  // array on every derivation, so an identity check would re-seed constantly
  // and stomp the user's manual collapses.
  const initialExpandedKey = $derived((initialExpanded ?? []).join('\u0000'));
  $effect(() => {
    const key = initialExpandedKey;
    untrack(() => {
      if (key === '') return;
      expanded = new Set(key.split('\u0000'));
    });
  });
  function toggleExpand(id: string, e?: Event) {
    e?.stopPropagation();
    const next = new Set(expanded);
    next.has(id) ? next.delete(id) : next.add(id);
    expanded = next;
  }
  const subRowsOf = (row: T) => (getSubRows ? (getSubRows(row) ?? []) : []);
  function rowExpandable(row: T): boolean {
    if (!expandEnabled) return false;
    if (isExpandable) return isExpandable(row);
    return subRowsOf(row).length > 0 || !!expandedContent;
  }

  // ── Row virtualization ────────────────────────────────────────────────────
  // Flatten the FULL `view` (no window) into row items + expanded same-shape
  // descendants + expanded custom blocks, in DOM order. `itemIndex` is this
  // item's position in the flat list (what the virtualizer indexes by);
  // `rowIndex` is this row's position among row-kind items only (what roving
  // j/k focus indexes by — block rows aren't focusable).
  type FlatItem =
    | {
        kind: 'row';
        row: T;
        depth: number;
        id: string;
        key: string;
        itemIndex: number;
        rowIndex: number;
      }
    | { kind: 'expanded'; row: T; id: string; key: string; itemIndex: number }
    | {
        kind: 'group';
        group: RowGroup<T>;
        id: string;
        key: string;
        itemIndex: number;
      };
  // ── Group-by (synthetic header rows over the same expansion path) ──────────
  // A group header is NOT of type T, so it travels as its own FlatItem kind
  // rather than as a faked row — that is what keeps `flatRows` (selection,
  // roving focus, cell coordinates) free of rows that aren't records.
  const groups = $derived.by(() =>
    groupBy
      ? groupRows(view, groupBy).map((group) => ({ ...group, id: `__group:${group.key}` }))
      : [],
  );
  /** Groups open by default (a wall of collapsed headers is an extra click per
   *  screen); a manual collapse survives because each id is only ever auto-opened
   *  once. */
  const autoExpandedGroups = new Set<string>();
  $effect(() => {
    const ids = groups.map((g) => g.id);
    untrack(() => {
      if (!groupBy || groupBy.collapsed) return;
      const add = ids.filter((id) => !autoExpandedGroups.has(id));
      if (!add.length) return;
      for (const id of add) autoExpandedGroups.add(id);
      expanded = new Set([...expanded, ...add]);
    });
  });
  const flatItems = $derived.by(() => {
    const out: FlatItem[] = [];
    let rowIndex = 0;
    const walk = (row: T, depth: number) => {
      const id = getRowId(row);
      out.push({
        kind: 'row',
        row,
        depth,
        id,
        key: id,
        itemIndex: out.length,
        rowIndex: rowIndex++,
      });
      if (!expanded.has(id)) return;
      const kids = subRowsOf(row);
      if (kids.length) for (const k of kids) walk(k, depth + 1);
      else if (expandedContent)
        out.push({ kind: 'expanded', row, id, key: `${id}::expanded`, itemIndex: out.length });
    };
    if (groupBy) {
      for (const group of groups) {
        out.push({ kind: 'group', group, id: group.id, key: group.id, itemIndex: out.length });
        if (expanded.has(group.id)) for (const row of group.rows) walk(row, 0);
      }
      return out;
    }
    for (const row of view) walk(row, 0);
    return out;
  });
  const flatRows = $derived(
    flatItems.filter((fi): fi is FlatItem & { kind: 'row' } => fi.kind === 'row'),
  );

  // Scroll container for the virtualizer (also the roving-focus DOM anchor,
  // bound on the `overflow-auto` wrapper div in the template below).
  let wrapperEl: HTMLDivElement | null = $state(null);
  // Drives the sticky actions column's separator (left border) — only shown
  // once the table has actually been scrolled horizontally, so a table that
  // fits doesn't show a stray divider line.
  let scrolledX = $state(false);
  function onTableScroll() {
    maybeRequestNextPage();
    scrolledX = (wrapperEl?.scrollLeft ?? 0) > 0;
  }
  // Named `rowVirt` (not `v`) — a per-cell `{@const v = ...}` already shadows
  // `v` inside the cell-render scope further down.
  // The WHOLE construction runs inside `untrack` — not just the `count:`
  // read — because `createVirtualizer`'s wrapper (`$lib/virtual/virtualizer.svelte`)
  // seeds its `$state` cache by calling `instance.getVirtualItems()`
  // synchronously, which calls `getItemKey(i)` for every item RIGHT THERE.
  // Without `untrack`, those calls read `flatItems` inside this derived's
  // tracked scope, so it still depended on flatItems.length in practice (a
  // `count: untrack(...)` alone did not fix it — confirmed by a failing
  // regression test). Only `browser`/`wrapperEl` (read for the condition,
  // outside `untrack`) should retrigger this derivation. Every row
  // expand/collapse changes flatItems.length; re-deriving here would call
  // createVirtualizer() again, discarding the measured row heights AND
  // resetting scrollOffset to 0 (virtual-core only syncs scrollOffset from a
  // live "scroll" DOM event — a fresh instance has none), which visually
  // snapped the list back to the top on every expand (root-caused
  // 2026-09-16). The effect below keeps count current instead.
  const rowVirt = $derived(
    browser && wrapperEl && virtualizeOn
      ? untrack(() =>
          createVirtualizer<HTMLDivElement, HTMLTableRowElement>({
            count: flatItems.length,
            getScrollElement: () => wrapperEl,
            estimateSize: () => rowH,
            // `?.` is load-bearing: the count-sync effect below runs in a LATER
            // pass than the render, so on any SHRINK of `flatItems` (a group
            // collapse, or switching a `groupBy` axis on, which replaces N row
            // items with one collapsed header) virtual-core still recomputes
            // measurements for indexes that no longer exist. The template
            // already guards that window with `{#if !fi}`; unguarded here it
            // threw an uncaught TypeError from inside the virtualizer and left
            // the table rendering a single group header (root-caused in the
            // browser on /pos/catalog, 2026-09-28).
            getItemKey: (i) => flatItems[i]?.key ?? i,
            // ~a viewport's worth of rows above/below (virtual-core applies this
            // symmetrically both directions already) at `normal` density on a
            // typical pane height — 10 left a scroll-back-up gap of unmeasured,
            // estimate-only rows (visible blank band) because so few rows above
            // the fold stayed mounted long enough to get their real height
            // cached. 500-row tables keep this cheap: `itemSizeCache` is keyed
            // by stable row key (see getItemKey), so heights survive scrolling
            // a row out and back in — this only widens the mounted window.
            overscan: 24,
          }),
        )
      : null,
  );
  // Keeps the already-created virtualizer's row count in sync without
  // recreating it (see note above) — setOptions() updates in place (and, per
  // the wrapper's own fix, immediately refreshes its cached virtual-items
  // list) instead of waiting for the next scroll/resize event. This can't be
  // a `$derived` (Svelte forbids mutating state — what setOptions does here —
  // inside one: `state_unsafe_mutation`), so it stays an effect, which runs
  // in a LATER pass than the template's own render effect. That leaves a
  // narrow window on a row COLLAPSE where the template can render against the
  // now-shorter `flatItems` while `vItems` still has an index for the removed
  // row — guarded below with `{#if fi}` rather than by trying to force effect
  // ordering.
  $effect(() => {
    const count = flatItems.length;
    rowVirt?.setOptions({ ...rowVirt.options, count });
  });
  const measureRow = (node: HTMLTableRowElement) => {
    rowVirt?.measureElement(node);
  };
  // A QUERY change (search/filter/sort) → snap back to the top, same intent
  // as the old renderLimit reset. Keyed on the query inputs, NOT on `view`:
  // `view` also changes identity whenever the rows prop is refreshed (every
  // cell-edit save re-fetches), and that must keep the scroll position.
  // Infinite mode: an APPEND (page > 1) must not yank the user back to the
  // top — only page-1 replacements snap.
  $effect(() => {
    void [search, filterSignature, sortSignature];
    untrack(() => {
      if (server?.infinite && serverPage > 1) return;
      rowVirt?.scrollToOffset(0);
    });
  });

  // ── Selection ──────────────────────────────────────────────────────────────
  function emitSelection(next: Set<string>, mode: RowSelectionMode = 'projection') {
    const changed = !sameSelection(selectedIds, next) || rowSelectionMode !== mode;
    selectedIds = next;
    rowSelectionMode = next.size > 0 ? mode : 'projection';
    if (changed) {
      selectionGeneration += 1;
      resetBulkTagDraft();
    }
    onSelectionChange?.(
      next,
      view.filter((r) => next.has(getRowId(r))),
    );
  }
  // Range-select anchor: the last row touched by a plain click, ctrl-click, or
  // checkbox toggle (NOT by a shift-click, which extends from the existing anchor).
  let lastAnchor = $state<string | null>(null);
  $effect(() => {
    const projectionIds = view.map(getRowId);
    untrack(() => {
      if (!selectable || rowSelectionMode === 'all-matching') return;
      const next = reconcileProjectionSelection(selectedIds, projectionIds);
      if (sameSelection(selectedIds, next)) return;
      if (lastAnchor && !next.has(lastAnchor)) lastAnchor = null;
      emitSelection(next);
    });
  });
  function clearSelectionForQuery(preserveAllMatching: boolean) {
    if (preserveAllMatching && rowSelectionMode === 'all-matching') return;
    lastAnchor = null;
    if (selectedIds.size > 0 || rowSelectionMode !== 'projection') emitSelection(new Set());
  }
  function toggleRow(id: string, e?: Event) {
    e?.stopPropagation();
    lastAnchor = id;
    const next = new Set(selectedIds);
    next.has(id) ? next.delete(id) : next.add(id);
    emitSelection(next, 'projection');
  }
  const viewIds = $derived(view.map(getRowId));
  const allSelected = $derived(viewIds.length > 0 && viewIds.every((id) => selectedIds.has(id)));
  const someSelected = $derived(!allSelected && viewIds.some((id) => selectedIds.has(id)));
  function toggleAll() {
    emitSelection(allSelected ? new Set() : new Set(viewIds), 'projection');
  }
  let selectingAllMatching = $state(false);
  function selectionRequestKey(): string {
    return JSON.stringify({
      search,
      sort,
      filters: Object.entries(filters)
        .filter(([, value]) => isFilterActive(value))
        .map(([key, value]) => [key, filterToParam(value)])
        .sort(([a], [b]) => a.localeCompare(b)),
      advanced,
      page: serverPage,
      scopeVersion: selectionScopeVersion,
    });
  }
  async function selectAllMatching() {
    if (!server?.onSelectAllMatching || selectingAllMatching) return;
    const resolveIds = server.onSelectAllMatching;
    const generation = selectionGeneration;
    const requestKey = selectionRequestKey();
    selectingAllMatching = true;
    try {
      const ids = await resolveIds();
      if (
        generation !== selectionGeneration ||
        requestKey !== selectionRequestKey() ||
        server?.onSelectAllMatching !== resolveIds
      )
        return;
      emitSelection(new Set(ids), 'all-matching');
    } catch {
      // Caller owns the domain-specific error surface; preserve current selection.
    } finally {
      selectingAllMatching = false;
    }
  }
  function runBulk(a: BulkAction<T>) {
    a.onSelect(selectedIds, visibleSelectedRows);
  }
  /** Danger action(s) last, per the floating bar's contract. */
  const sortedBulkActions = $derived(
    [...(bulkActions ?? [])].sort((a, b) => (a.danger ? 1 : 0) - (b.danger ? 1 : 0)),
  );

  // ── Row click: modifier-aware selection (OS file-manager idioms) ──────────
  // Ctrl/Cmd+click toggles the row (no nav). Shift+click extends a contiguous
  // range from lastAnchor over the CURRENT view order, unioned into the
  // existing selection. Plain click sets the anchor and falls through to
  // onRowClick. Applies even when onRowClick is undefined (checkbox-only
  // tables still get modifier-click selection).
  function handleRowClick(id: string, row: T, e: MouseEvent) {
    if (interactiveTarget(e.target)) return;
    if (selectable && (e.ctrlKey || e.metaKey)) {
      toggleRow(id);
      return;
    }
    if (selectable && e.shiftKey) {
      e.preventDefault(); // avoid text-selection artifacts while shift-clicking
      const ids = viewIds;
      const from = ids.indexOf(lastAnchor ?? id);
      const to = ids.indexOf(id);
      if (from > -1 && to > -1) {
        const [lo, hi] = from < to ? [from, to] : [to, from];
        const next = new Set(selectedIds);
        for (const rid of ids.slice(lo, hi + 1)) next.add(rid);
        emitSelection(next);
      }
      return;
    }
    lastAnchor = id;
    if (onRowClick) {
      onRowClick(row);
      return;
    }
    // Anchors (title link / open affordance) already handle their own click —
    // avoid double-opening the record when the click bubbles up from one.
    if (rowOpenOn && titleColumn && !(e.target as HTMLElement).closest('a')) {
      const href = titleColumn.href(row);
      if (href) void openRecord(href, resolvedOpenMode);
    }
  }

  // ── Roving row focus (WAI-ARIA grid pattern: j/k, arrows, Enter, Space) ────
  // (`wrapperEl` is declared above, next to the virtualizer that reads it.)
  let searchInputEl: HTMLInputElement | null = $state(null);
  let focusedIndex = $state(-1);
  function focusRow(i: number) {
    if (flatRows.length === 0) return;
    kOff = null;
    focusedIndex = Math.max(0, Math.min(i, flatRows.length - 1));
    // Bring the target into the virtualizer's rendered range first (it may not
    // be mounted yet), then settle with a DOM scrollIntoView once it measures.
    rowVirt?.scrollToIndex(flatRows[focusedIndex].itemIndex, { align: 'auto' });
    requestAnimationFrame(() => {
      wrapperEl
        ?.querySelector<HTMLElement>(`[data-row-index="${focusedIndex}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    });
  }

  // Table-wrapper hotkeys — element-scoped (never global), so a page-level
  // Mod+A/Escape/etc. outside the table keeps native behavior. Bare keys
  // (j/k, /, Delete, Backspace, arrows, Enter, Space) stay input-safe by the
  // library's default (protects inline-edit inputs); Mod+A gets an explicit
  // `ignoreInputs` override so it doesn't hijack native text select-all while
  // inline-editing a cell.
  const gridAttachment = createHotkeysAttachment(() => {
    if (!gridMode) return [];
    const rowKeys = !sel && !cellMode && !cellControlFocused;
    const danger = bulkOn ? bulkActions?.find((a) => a.danger) : undefined;
    return [
      {
        hotkey: 'Mod+A',
        callback: () => emitSelection(new Set(viewIds)),
        options: { enabled: selectable, ignoreInputs: true },
      },
      {
        hotkey: 'Escape',
        callback: () => {
          emitSelection(new Set());
          copiedRowIds = null;
        },
        options: {
          enabled: selectable && selectedIds.size > 0 && !cellControlFocused,
          stopPropagation: false,
        },
      },
      {
        hotkey: 'Delete',
        callback: () => {
          if (danger && selectedIds.size > 0) runBulk(danger);
        },
        options: { enabled: !cellControlFocused },
      },
      {
        hotkey: 'Backspace',
        callback: () => {
          if (danger && selectedIds.size > 0) runBulk(danger);
        },
        options: { enabled: !cellControlFocused },
      },
      {
        hotkey: '/',
        callback: () => searchInputEl?.focus(),
        options: { enabled: searchOn },
      },
      // `enabled: !sel` on every roving-focus binding below is load-bearing,
      // not just belt-and-suspenders alongside each callback's own `!sel`
      // check: this library's hotkeys default to `stopPropagation: true` and
      // apply it BEFORE invoking the callback (`registration.options.enabled`
      // is the only thing that skips that step) — so with `sel` active but no
      // `enabled` gate, these document-scoped bindings swallowed
      // ArrowUp/ArrowDown/Enter/Space before `onGridKeydown`'s own cell-nav
      // cases (`moveSel`/`startEdit`) ever saw them, even though the callback
      // itself correctly no-opped. Cell selection must fully own these keys.
      // They also stand down in cell mode (`onGridKeydown` owns the keys there) and while a
      // control inside a cell has focus (the key belongs to that control).
      { hotkey: 'ArrowDown', callback: () => moveCursor(1, 0), options: { enabled: rowKeys } },
      { hotkey: 'J', callback: () => moveCursor(1, 0), options: { enabled: rowKeys } },
      { hotkey: 'ArrowUp', callback: () => moveCursor(-1, 0), options: { enabled: rowKeys } },
      { hotkey: 'K', callback: () => moveCursor(-1, 0), options: { enabled: rowKeys } },
      {
        hotkey: 'Enter',
        callback: () => {
          const fr = flatRows[focusedIndex];
          if (fr && !interactiveTarget(document.activeElement)) onRowClick?.(rowView(fr));
        },
        options: { enabled: rowKeys && !onRowActivate },
      },
      {
        hotkey: 'Space',
        callback: () => {
          if (!selectable) return;
          const fr = flatRows[focusedIndex];
          if (fr) toggleRow(fr.id);
        },
        options: { enabled: rowKeys && !onRowActivate },
      },
    ];
  });

  // ── Cell editing (Notion-style select/edit + Excel fill handle) ────────────
  // Coordinates are (flatRows index, visibleColumns index) — the VISUAL grid,
  // so sorting/filtering/reordering never desync what the user sees from
  // what a key or drag acts on. Every cell is addressable/selectable (owner
  // directive 2026-09-29); only editable/customEditable columns can open an
  // editor — `editing` opens the built-in input, `customOpen` signals a
  // `cells`/`cell` snippet to open ITS own editor (e.g. InlineTagsCell's tag
  // popover) via the `open`/`onOpenChange` DataCellContext fields.
  type Pos = { r: number; c: number };
  let sel = $state<{ a: Pos; b: Pos } | null>(null);
  let editing = $state<Pos | null>(null);
  let customOpen = $state<Pos | null>(null);
  let editVal = $state('');
  let editNumber = $state<NumberInputDraft>('');
  /** rowId → draft overlay shown while a save is in flight (visual feedback = trust). */
  let pending = $state(new Map<string, EditDraft>());

  // ── Keyboard cell cursor (spec 154) ─────────────────────────────────────────
  // The wrapper stays the one focus owner and the active position is a cell.
  // Data rows keep `focusedIndex`; `kOff` holds the positions that are not data
  // rows (the header, or the flatItems index of a group / expanded row). `kCol`
  // is the column among the navigable cells; null = row mode. On a data column
  // the cursor IS `sel`, so edit and copy keys keep one code path.
  let kOff = $state<'head' | number | null>(null);
  let kCol = $state<number | null>(null);
  const dataColOffset = $derived((selectable ? 1 : 0) + (expandEnabled ? 1 : 0));
  const bodyColCount = $derived(dataColOffset + visibleColumns.length + (rowActions ? 1 : 0));
  const headColCount = () => bodyColCount + (addColShown ? 1 : 0); // declared below
  /** A pointer can move the row without going through the cursor: a data row wins. */
  const offRow = $derived(sel || focusedIndex >= 0 ? null : kOff);
  const cellMode = $derived(offRow !== null || kCol !== null);
  const curCol = () => (sel ? sel.b.c + dataColOffset : kCol);
  /** Id suffix of the navigable cell in column `col`. */
  function navKey(col: number): string {
    if (selectable && col === 0) return '@select';
    if (expandEnabled && col === dataColOffset - 1) return '@expand';
    const c = visibleColumns[col - dataColOffset];
    if (c) return encodeURIComponent(c.key);
    return rowActions && col === dataColOffset + visibleColumns.length ? '@actions' : '@add';
  }
  function cursorPos(): 'head' | number | null {
    if (offRow !== null) return offRow;
    return flatRows[sel?.b.r ?? focusedIndex]?.itemIndex ?? null;
  }
  function setCursor(pos: 'head' | number, col: number | null) {
    const fi = pos === 'head' ? undefined : flatItems[pos];
    if (pos !== 'head' && !fi) return;
    if (!fi || fi.kind !== 'row') {
      if (customOpen) customOpen = null;
      sel = null;
      focusedIndex = -1;
      kOff = pos;
      kCol = pos === 'head' ? Math.min(col ?? 0, headColCount() - 1) : col;
      if (pos !== 'head') rowVirt?.scrollToIndex(pos, { align: 'auto' });
      return;
    }
    kCol = col === null ? null : Math.min(col, bodyColCount - 1);
    const ci = kCol === null ? -1 : kCol - dataColOffset;
    if (ci >= 0 && ci < visibleColumns.length && !onRowActivate) selectCell(fi.rowIndex, ci);
    else {
      if (customOpen) customOpen = null;
      sel = null;
      focusRow(fi.rowIndex);
    }
  }
  function moveCursor(dr: number, dc: number) {
    const last = flatItems.length - 1;
    if (last < 0) return;
    let pos = cursorPos();
    let col = curCol();
    if (pos === null) pos = dr < 0 ? last : 0;
    else if (dr && pos === 'head') pos = dr > 0 ? 0 : 'head';
    else if (dr && pos !== 'head') {
      const next = pos + dr;
      // The header is part of cell navigation only; row mode stops at the first row.
      pos = next < 0 ? (col === null ? 0 : 'head') : Math.min(last, next);
    }
    if (dc) {
      const max = (pos === 'head' ? headColCount() : bodyColCount) - 1;
      col = col === null ? (dc > 0 ? 0 : max) : Math.max(0, Math.min(max, col + dc));
    }
    setCursor(pos, col);
  }
  function cursorTo(where: 'home' | 'end' | 'first' | 'last') {
    if (flatItems.length === 0) return;
    if (where === 'first') return setCursor('head', 0);
    if (where === 'last') return setCursor(flatItems.length - 1, bodyColCount - 1);
    const pos = cursorPos() ?? 0;
    const max = (pos === 'head' ? headColCount() : bodyColCount) - 1;
    setCursor(pos, where === 'home' ? 0 : max);
  }

  const activeDescendant = $derived.by(() => {
    if (!gridMode) return undefined;
    if (offRow === 'head') return `${instanceId}-head-${navKey(kCol ?? 0)}`;
    const mounted = (itemIndex: number) =>
      rowVirt ? rowVirt.getVirtualItems().some((item) => item.index === itemIndex) : !virtualizeOn;
    if (offRow !== null) {
      const fi = flatItems[offRow];
      return fi && mounted(offRow)
        ? `${instanceId}-block-${encodeURIComponent(fi.key)}`
        : undefined;
    }
    const row = flatRows[sel?.b.r ?? focusedIndex];
    if (!row || !mounted(row.itemIndex)) return undefined;
    const col = curCol();
    return col === null
      ? `${instanceId}-row-${encodeURIComponent(row.id)}`
      : `${instanceId}-cell-${encodeURIComponent(row.id)}-${navKey(col)}`;
  });
  function activeCellEl(): HTMLElement | null {
    const el = activeDescendant ? document.getElementById(activeDescendant) : null;
    return el && el.getAttribute('role') !== 'row' ? el : null;
  }
  // The active cell shows the focus ring (a selected data cell already has its own
  // outline) and is scrolled into view. Set from here because the cell may be a
  // caller's row that mounts later; Svelte does not manage this attribute.
  $effect(() => {
    if (!cellMode && !sel) return;
    const el = activeCellEl();
    if (!el) return;
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (sel) return;
    el.setAttribute('data-kactive', '');
    return () => el.removeAttribute('data-kactive');
  });

  /** Controls inside cells leave the Tab order: the grid is one Tab stop, its cells are
   *  reached with the arrow keys and entered with Enter. Re-applied as rows mount, so
   *  callers' cell snippets need no change. */
  function gridTabStops(node: HTMLElement) {
    if (!gridMode) return;
    const strip = () => {
      for (const el of node.querySelectorAll<HTMLElement>(
        ':is(th, td) :is(a[href], button, input, select, textarea, [tabindex]):not([tabindex="-1"])',
      )) {
        el.setAttribute('tabindex', '-1');
        el.setAttribute('data-kstop', '');
      }
    };
    strip();
    const observer = new MutationObserver(strip);
    observer.observe(node, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['tabindex'],
    });
    return () => observer.disconnect();
  }
  function cellControls(cell: Element): HTMLElement[] {
    const all = [
      ...cell.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, [data-kstop]',
      ),
    ].filter(
      (el) =>
        !el.matches(':disabled, [aria-disabled="true"], [type="hidden"]') &&
        !el.closest('[hidden], [inert], [aria-hidden="true"]'),
    );
    // A title cell links the same record twice (the title and its open arrow): one control.
    return all.filter(
      (el, i) =>
        !(el instanceof HTMLAnchorElement) ||
        all.findIndex((o) => o instanceof HTMLAnchorElement && o.href === el.href) === i,
    );
  }
  function cursorRowAction() {
    const fr = flatRows[sel?.b.r ?? focusedIndex];
    if (!fr) return;
    if (onRowActivate) onRowActivate(rowView(fr), { source: 'keyboard' });
    else onRowClick?.(rowView(fr));
  }
  /** Keys of the cell cursor while the grid itself has focus; true = handled. */
  function onCursorKey(e: KeyboardEvent): boolean {
    const mod = e.ctrlKey || e.metaKey;
    const inCells = cellMode || !!sel;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowLeft':
        if (mod || e.altKey || (e.shiftKey && sel)) return false;
        moveCursor(0, e.key === 'ArrowRight' ? 1 : -1);
        return true;
      case 'ArrowDown':
      case 'ArrowUp':
        // Row mode belongs to the hotkey bindings; Shift extends a cell range.
        if (!inCells || mod || e.altKey || (e.shiftKey && sel)) return false;
        moveCursor(e.key === 'ArrowDown' ? 1 : -1, 0);
        return true;
      case 'Home':
        cursorTo(mod ? 'first' : 'home');
        return true;
      case 'End':
        cursorTo(mod ? 'last' : 'end');
        return true;
      case 'Enter':
      case 'F2': {
        if (!inCells) return false;
        const c = sel ? visibleColumns[sel.b.c] : undefined;
        if (c && (colEditable(c) || customCellCanEdit(c))) return false; // the editor opens
        const cell = activeCellEl();
        const controls = cell ? cellControls(cell) : [];
        // A header's resize handle is reached with F2 and Tab; it does not turn the
        // header's one action (sort, filter, add column) into a two-step.
        const actions = controls.filter((el) => !el.matches('[role="separator"]'));
        const one = actions.length === 1 ? actions[0] : null;
        if (
          one &&
          e.key === 'Enter' &&
          one.matches(
            'a, button, [role="button"], [role="link"], [role="checkbox"], [role="switch"], input[type="checkbox"], input[type="radio"]',
          )
        )
          one.click();
        else if (controls.length) controls[0].focus();
        else if (e.key === 'Enter') cursorRowAction();
        return true;
      }
      case ' ': {
        if (!inCells) return false;
        const c = sel ? visibleColumns[sel.b.c] : undefined;
        if (c && colType(c) === 'boolean' && colEditable(c)) return false;
        const cell = activeCellEl();
        const controls = cell ? cellControls(cell) : [];
        const fr = flatRows[sel?.b.r ?? focusedIndex];
        if (
          controls.length === 1 &&
          controls[0].matches('[role="checkbox"], [role="switch"], input[type="checkbox"]')
        )
          controls[0].click();
        else if (selectable && fr) toggleRow(fr.id);
        else if (onRowActivate && fr) cursorRowAction();
        else return false;
        return true;
      }
      case 'Escape':
        if (sel || !cellMode) return false; // a cell selection has its own Escape below
        kCol = null;
        if (kOff === 'head') kOff = null;
        return true;
    }
    return false;
  }
  /** Keys while focus is on a control inside a cell: Tab walks that cell's controls and
   *  then returns to the grid; Escape returns at once. */
  function onCellInnerKey(e: KeyboardEvent): boolean {
    if (e.defaultPrevented || editing || customOpen || !(e.target instanceof HTMLElement))
      return false;
    const cell = e.target.closest('th, td');
    if (!cell || !wrapperEl?.contains(cell)) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      wrapperEl.focus({ preventScroll: true });
      return true;
    }
    if (e.key !== 'Tab') return false;
    const list = cellControls(cell);
    const at = list.indexOf(e.target);
    if (at < 0) return false;
    e.preventDefault();
    (list[at + (e.shiftKey ? -1 : 1)] ?? wrapperEl).focus({ preventScroll: true });
    return true;
  }
  /** `${rowId}|${key}` of cells whose last save failed. */
  let failed = $state(new Set<string>());
  let fillTo = $state<number | null>(null);
  /** Last copied range/rows — drives the dotted "marching ants" outline.
   *  Cleared by Escape, a new copy, or any edit/paste (inside `saveCells`).
   *  Pure selection moves (arrows/click) do NOT clear it (Excel semantics). */
  let copied = $state<{ a: Pos; b: Pos } | null>(null);
  let copiedRowIds = $state<Set<string> | null>(null);
  /** Click/drag range-select — mirrors the fill-handle's document-level drag
   *  pattern (`fillTo`/`onFillMove`/`onFillEnd`) but for the cell range
   *  itself. Anchor/start-point/moved are plain (non-reactive) bookkeeping;
   *  only `dragging` drives template/document-listener wiring. */
  let dragAnchor: Pos | null = null;
  let dragStartClient: { x: number; y: number } | null = null;
  let dragMoved = false;
  let dragging = $state(false);
  /** Set when a drag (or a re-edit-opening click) should keep the click event
   *  from also firing the row's `onclick` (row navigation). A plain click
   *  leaves this false so `onRowClick` still fires after selecting the cell. */
  let suppressNextClick = false;
  let pendingCells = $state(new Set<string>());
  let blockedRows = $state(new Set<string>());
  let conflictRows = $state(new Set<string>());
  const actionRuntime = tryUseActions();
  let selectionScopeVersion = actionRuntime?.scopeVersion;
  // svelte-ignore state_referenced_locally
  const saves = rowSaveController ?? createRowSaveController();
  const unsubscribeSaves = saves.subscribe(() => {
    const view = saves.view();
    pending = view.values;
    pendingCells = view.pending;
    failed = view.failed;
    blockedRows = view.blocked;
    conflictRows = view.conflicts;
  });
  $effect(() => {
    const scopeVersion = actionRuntime?.scopeVersion;
    if (scopeVersion !== undefined)
      untrack(() => {
        const scopeChanged = selectionScopeVersion !== scopeVersion;
        selectionScopeVersion = scopeVersion;
        saves.reset(scopeVersion);
        if (scopeChanged) {
          clearSelectionForQuery(false);
          resetBulkTagRegistry();
          resetBulkTagDraft();
        }
        editing = null;
        editVal = '';
        editNumber = '';
        sel = null;
        fillTo = null;
        copied = null;
        copiedRowIds = null;
        dragging = false;
      });
  });
  const cellKey = saves.key;
  onDestroy(() => {
    unsubscribeSaves();
    if (!rowSaveController) saves.dispose();
  });
  $effect(() => {
    const source = flatRows.map((fr) => ({ id: fr.id, draft: canonicalDraft(fr) }));
    untrack(() => {
      for (const row of source) saves.reconcile(row.id, row.draft);
    });
  });
  const selBox = $derived(
    sel
      ? {
          r0: Math.min(sel.a.r, sel.b.r),
          r1: Math.max(sel.a.r, sel.b.r),
          c0: Math.min(sel.a.c, sel.b.c),
          c1: Math.max(sel.a.c, sel.b.c),
        }
      : null,
  );
  const fillBox = $derived(
    selBox && fillTo != null
      ? { r0: Math.min(selBox.r0, fillTo), r1: Math.max(selBox.r1, fillTo) }
      : null,
  );
  const inSel = (r: number, c: number) =>
    !!selBox && r >= selBox.r0 && r <= selBox.r1 && c >= selBox.c0 && c <= selBox.c1;
  const inFill = (r: number, c: number) =>
    !!fillBox && !!selBox && r >= fillBox.r0 && r <= fillBox.r1 && c >= selBox.c0 && c <= selBox.c1;
  const isCorner = (r: number, c: number) => !!selBox && r === selBox.r1 && c === selBox.c1;
  const copiedBox = $derived(
    copied
      ? {
          r0: Math.min(copied.a.r, copied.b.r),
          r1: Math.max(copied.a.r, copied.b.r),
          c0: Math.min(copied.a.c, copied.b.c),
          c1: Math.max(copied.a.c, copied.b.c),
        }
      : null,
  );
  /** Per-side boundary flags for the copied "marching ants" outline — a
   *  range copy draws only the OUTER edge (per-side border classes, not a
   *  uniform outline, so interior cells stay unbordered); a row-selection
   *  copy outlines each selected row's full visible width independently. */
  function copiedSides(
    r: number,
    c: number,
    rowId: string,
  ): { t: boolean; right: boolean; b: boolean; l: boolean } | null {
    if (
      copiedBox &&
      r >= copiedBox.r0 &&
      r <= copiedBox.r1 &&
      c >= copiedBox.c0 &&
      c <= copiedBox.c1
    ) {
      return {
        t: r === copiedBox.r0,
        right: c === copiedBox.c1,
        b: r === copiedBox.r1,
        l: c === copiedBox.c0,
      };
    }
    if (copiedRowIds?.has(rowId)) {
      return { t: true, b: true, l: c === 0, right: c === visibleColumns.length - 1 };
    }
    return null;
  }
  // Drop stale coordinates when the grid they index changes shape.
  $effect(() => {
    const rows = flatRows.length,
      cols = visibleColumns.length;
    untrack(() => {
      if (sel && (sel.a.r >= rows || sel.b.r >= rows || sel.a.c >= cols || sel.b.c >= cols))
        sel = null;
      if (
        copied &&
        (copied.a.r >= rows || copied.b.r >= rows || copied.a.c >= cols || copied.b.c >= cols)
      )
        copied = null;
      if (editing && (editing.r >= rows || editing.c >= cols)) editing = null;
    });
  });

  /** Current value as the draft string (pending overlay wins over the row). */
  function cellStr(fr: { row: T; id: string }, c: DataColumn<T>): string {
    const ov = pending.get(fr.id)?.[c.key];
    if (ov !== undefined) return ov;
    const v = acc(c)(fr.row);
    if (v == null) return '';
    if (colType(c) === 'date') {
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
      if (typeof v === 'string') return v.slice(0, 10);
    }
    return String(v);
  }
  /** Row with the pending overlay folded in, so custom cells never snap back. */
  function rowView(fr: { row: T; id: string }): T {
    const ov = pending.get(fr.id);
    if (!ov || typeof fr.row !== 'object' || fr.row === null) return fr.row;
    const patch: Record<string, unknown> = {};
    for (const c of editableCols) {
      const v = ov[c.key];
      if (v === undefined) continue;
      const t = colType(c);
      patch[c.key] =
        t === 'number' ? (v === '' ? null : Number(v)) : t === 'boolean' ? v === 'true' : v;
    }
    return { ...(fr.row as object), ...patch } as T;
  }
  function canonicalDraft(fr: { row: T; id: string }): EditDraft {
    const d: EditDraft = {};
    for (const c of editableCols) {
      const value = acc(c)(fr.row);
      d[c.key] =
        value == null
          ? ''
          : colType(c) === 'date'
            ? value instanceof Date
              ? value.toISOString().slice(0, 10)
              : String(value).slice(0, 10)
            : String(value);
    }
    return d;
  }
  async function saveCells(batch: { r: number; changes: EditDraft }[]) {
    const persist = onSaveRow;
    if (!persist) return;
    const jobs = batch
      .map(({ r, changes }) => ({ fr: flatRows[r], changes }))
      .filter(({ fr, changes }) => fr && Object.keys(changes).length > 0);
    if (!jobs.length) return;
    copied = null;
    copiedRowIds = null;
    const retainUnsent = jobs.map(({ fr, changes }) =>
      saves.prepareAdmissionFailure(fr.id, changes),
    );
    const execute = async (context?: CommandContext): Promise<CommandOutcome<RowOutcome[]>> => {
      const results = await Promise.all(
        jobs.map(({ fr, changes }) =>
          saves.save(
            fr.id,
            fr.row,
            canonicalDraft(fr),
            changes,
            persist,
            context ? { ...context, acknowledge: () => {} } : undefined,
          ),
        ),
      );
      return completeRowSaves(results, onSaveComplete, context);
    };
    await runDraftCommand(actionRuntime, 'table.save', execute, () => {
      for (const retain of retainUnsent) retain();
    });
  }

  function selectCell(r: number, c: number, extend = false) {
    // Moving to a different cell closes any open custom-cell editor (tag
    // popover, etc.) — only the currently selected cell may hold one open.
    if (customOpen && (customOpen.r !== r || customOpen.c !== c)) customOpen = null;
    sel = extend && sel ? { a: sel.a, b: { r, c } } : { a: { r, c }, b: { r, c } };
    kOff = null;
    kCol = c + dataColOffset;
    focusedIndex = r;
    wrapperEl?.focus({ preventScroll: true });
    rowVirt?.scrollToIndex(flatRows[r]?.itemIndex ?? r, { align: 'auto' });
  }
  function moveSel(dr: number, dc: number, extend = false) {
    if (!sel) return;
    const from = sel.b;
    const r = Math.max(0, Math.min(flatRows.length - 1, from.r + dr));
    // Every cell is selectable now — arrow/Tab moves land on read-only
    // columns too instead of skipping them.
    const c = Math.max(0, Math.min(visibleColumns.length - 1, from.c + dc));
    selectCell(r, c, extend);
  }
  function startEdit(pos: Pos, seed?: string) {
    const c = visibleColumns[pos.c],
      fr = flatRows[pos.r];
    if (!c || !fr || blockedRows.has(fr.id)) return;
    if (colEditable(c)) {
      if (colType(c) === 'boolean') {
        const current = cellStr(fr, c);
        const next = failed.has(cellKey(fr.id, c.key))
          ? current
          : current === 'true'
            ? 'false'
            : 'true';
        void saveCells([{ r: pos.r, changes: { [c.key]: next } }]);
        return;
      }
      editVal = seed ?? cellStr(fr, c);
      if (colType(c) === 'number') editNumber = editVal;
      editing = pos;
      if (colType(c) === 'select') {
        // The Select adapter does not forward attachments to its native
        // control, so focus + open it once the editor has flushed — still
        // inside the click's activation window, which `showPicker()` needs
        // (owner 2026-09-30: UOM took three clicks — select, mount, open).
        void tick().then(() => {
          const el = wrapperEl?.querySelector<HTMLSelectElement>('td.dt-editing select');
          if (!el) return;
          el.focus();
          try {
            el.showPicker?.();
          } catch {
            /* no activation / unsupported: the focused select opens on Space */
          }
        });
      }
      return;
    }
    if (customCellCanEdit(c)) customOpen = pos;
  }
  function commitEdit(move?: [number, number]) {
    const pos = editing;
    if (!pos) return;
    editing = null;
    const c = visibleColumns[pos.c],
      fr = flatRows[pos.r];
    if (c && fr) {
      // Keep the native numeric draft (including empty) until the string save boundary.
      const next = colType(c) === 'number' ? String(editNumber ?? '') : editVal;
      if (next !== cellStr(fr, c) || failed.has(cellKey(fr.id, c.key)))
        void saveCells([{ r: pos.r, changes: { [c.key]: next } }]);
    }
    wrapperEl?.focus({ preventScroll: true });
    if (move) moveSel(move[0], move[1]);
  }
  function cancelEdit() {
    editing = null;
    wrapperEl?.focus({ preventScroll: true });
  }
  function onCellPointerDown(r: number, c: number, e: PointerEvent) {
    if (!gridMode || onRowActivate || interactiveTarget(e.target)) return;
    if (e.button !== 0 || e.ctrlKey || e.metaKey) return; // modifier-clicks keep row semantics
    if (editing && editing.r === r && editing.c === c) return;
    if (editing) commitEdit();
    // Cancel the default mousedown focus move: it would land on the wrapper
    // AFTER the editor mounts and blur-commit it on the same click.
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) {
      e.preventDefault();
      selectCell(r, c, true);
      return;
    }
    const again = !!sel && sel.a.r === r && sel.a.c === c && sel.b.r === r && sel.b.c === c;
    selectCell(r, c);
    if (again) {
      suppressNextClick = true; // opening an editor must not also fire row navigation
      startEdit({ r, c }); // Notion: clicking the selected cell opens it
      return;
    }
    // A plain click on a NEW cell: start tracking a possible drag. Left
    // unresolved (dragging=true, dragMoved=false) until pointerup/pointermove
    // — a plain click that never moves lets the row's onclick fire normally.
    dragAnchor = { r, c };
    dragStartClient = { x: e.clientX, y: e.clientY };
    dragMoved = false;
    dragging = true;
  }
  const DRAG_THRESHOLD_PX = 4;
  const AUTOSCROLL_EDGE_PX = 32;
  const AUTOSCROLL_STEP_PX = 16;
  /** ponytail: fixed-step nudge per pointermove event, not a rAF ramp — the
   *  drag itself already fires pointermove often enough to feel smooth for a
   *  table-sized scroll region; upgrade to a rAF loop if it ever feels coarse
   *  on a very tall viewport. */
  function autoScrollDuringDrag(clientY: number) {
    if (!wrapperEl) return;
    const rect = wrapperEl.getBoundingClientRect();
    if (clientY < rect.top + AUTOSCROLL_EDGE_PX) wrapperEl.scrollTop -= AUTOSCROLL_STEP_PX;
    else if (clientY > rect.bottom - AUTOSCROLL_EDGE_PX) wrapperEl.scrollTop += AUTOSCROLL_STEP_PX;
  }
  function onSelDragMove(e: PointerEvent) {
    if (!dragging || !dragAnchor || !dragStartClient) return;
    if (!dragMoved) {
      const dx = e.clientX - dragStartClient.x,
        dy = e.clientY - dragStartClient.y;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      dragMoved = true;
    }
    autoScrollDuringDrag(e.clientY);
    const cellEl = document
      .elementFromPoint(e.clientX, e.clientY)
      ?.closest<HTMLElement>('td[data-r]');
    if (!cellEl) return;
    const r = Number(cellEl.dataset.r),
      c = Number(cellEl.dataset.c);
    if (Number.isNaN(r) || Number.isNaN(c)) return;
    sel = { a: dragAnchor, b: { r, c } };
    focusedIndex = r;
  }
  function onSelDragEnd() {
    if (!dragging) return;
    dragging = false;
    suppressNextClick = dragMoved; // dragged past the threshold → the trailing click isn't a "plain click"
    dragAnchor = null;
    dragStartClient = null;
    dragMoved = false;
  }
  function onGridKeydown(e: KeyboardEvent) {
    if (!gridMode) return;
    if (e.target !== wrapperEl) {
      if (onCellInnerKey(e)) return;
    } else if (!editing && !customOpen && onCursorKey(e)) {
      e.preventDefault();
      return;
    }
    if (
      onRowActivate &&
      e.target === wrapperEl &&
      !editing &&
      !customOpen &&
      (e.key === 'Enter' || (e.key === ' ' && !selectable))
    ) {
      const row = flatRows[focusedIndex];
      if (row) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onRowActivate(rowView(row), { source: 'keyboard' });
      }
      return;
    }
    // Copy shortcuts work regardless of `sel`/focus target — row-selection
    // copy must fire even when focus is on a row checkbox, not the wrapper.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      if (e.shiftKey) {
        e.preventDefault();
        void copySelectionWithHeader();
      }
      // Plain Mod+C: let the browser's native `copy` event fire (onGridCopy).
      return;
    }
    if (!sel || editing || e.target !== wrapperEl) return; // inner inputs own their keys
    const ext = e.shiftKey;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        return moveSel(1, 0, ext);
      case 'ArrowUp':
        e.preventDefault();
        return moveSel(-1, 0, ext);
      case 'ArrowRight':
        e.preventDefault();
        return moveSel(0, 1, ext);
      case 'ArrowLeft':
        e.preventDefault();
        return moveSel(0, -1, ext);
      case 'Tab': {
        // Spreadsheet Tab only where cells are edited, and only while there is a next cell
        // in the row: at the row's edge, and everywhere else, Tab leaves the table.
        const next = sel.b.c + (ext ? -1 : 1);
        if (!editOn || next < 0 || next >= visibleColumns.length) return;
        e.preventDefault();
        return moveSel(0, ext ? -1 : 1);
      }
      case 'Enter':
      case 'F2':
        e.preventDefault();
        return startEdit(sel.b);
      case ' ':
        if (colType(visibleColumns[sel.b.c]) === 'boolean') {
          e.preventDefault();
          startEdit(sel.b);
        }
        return;
      case 'Escape':
        sel = null;
        kCol = null;
        copied = null;
        copiedRowIds = null;
        return;
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const col = visibleColumns[sel.b.c];
      const t = colType(col);
      // Typing-to-replace only applies to the built-in text/number editor —
      // a read-only or custom (e.g. tag) cell ignores keystrokes.
      if (colEditable(col) && (t === 'text' || t === 'number')) {
        e.preventDefault();
        startEdit(sel.b, e.key); // spreadsheet: typing replaces the value
      }
    }
  }
  function onEditorKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitEdit([e.shiftKey ? -1 : 1, 0]);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      commitEdit([0, e.shiftKey ? -1 : 1]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    }
    e.stopPropagation();
  }

  // ── Copy / paste (Ctrl/Cmd+C / +V, Ctrl+Shift+C with header) ───────────────
  // Visible columns only, in visible order; group-header rows never carry an
  // `r` index into `flatRows` so they're already excluded. Row-selection copy
  // (via checkboxes) wins over a cell range when both exist.
  function copyCellValue(c: DataColumn<T>, row: T): string {
    if (c.exportValue) {
      const v = c.exportValue(row);
      return v == null ? '' : String(v);
    }
    const raw = acc(c)(row);
    if (raw == null) return '';
    const t = colType(c);
    if (t === 'boolean') return raw ? 'TRUE' : 'FALSE';
    if (t === 'date') {
      const d = raw instanceof Date ? raw : typeof raw === 'string' ? new Date(raw) : null;
      return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : String(raw);
    }
    if (t === 'select') {
      const opt = c.options?.().find((o) => String(o.value) === String(raw));
      return opt ? opt.label : String(raw);
    }
    return String(raw); // number/money: the raw number, no currency symbol
  }
  function rangeCopyRows(): string[][] | null {
    if (!selBox) return null;
    const cols = visibleColumns.slice(selBox.c0, selBox.c1 + 1);
    const out: string[][] = [];
    for (let r = selBox.r0; r <= selBox.r1; r++) {
      const fr = flatRows[r];
      if (fr) out.push(cols.map((c) => copyCellValue(c, fr.row)));
    }
    return out.length ? out : null;
  }
  function rowCopyRows(): { rows: string[][]; ids: string[] } | null {
    if (selectedIds.size === 0) return null;
    const rows = view.filter((row) => selectedIds.has(getRowId(row)));
    if (!rows.length) return null;
    return {
      rows: rows.map((row) => visibleColumns.map((c) => copyCellValue(c, row))),
      ids: rows.map(getRowId),
    };
  }
  /** Builds the TSV/HTML payload, marks the copied outline, and toasts —
   *  shared by the native `copy` event and the manual Ctrl+Shift+C path.
   *  Row selection wins when both a row selection and a cell range exist. */
  function prepareCopyPayload(withHeader: boolean): { tsv: string; html: string } | null {
    const row = rowCopyRows();
    if (row) {
      const rows = withHeader ? [visibleColumns.map((c) => colLabel(c)), ...row.rows] : row.rows;
      copied = null;
      copiedRowIds = new Set(row.ids);
      toastSuccess(m.data_table_copied_rows({ n: row.ids.length }));
      return { tsv: toTsv(rows), html: toHtmlTable(rows) };
    }
    if (!selBox) return null;
    const cells = rangeCopyRows();
    if (!cells) return null;
    const cols = visibleColumns.slice(selBox.c0, selBox.c1 + 1);
    const rows = withHeader ? [cols.map((c) => colLabel(c)), ...cells] : cells;
    copiedRowIds = null;
    copied = { a: { r: selBox.r0, c: selBox.c0 }, b: { r: selBox.r1, c: selBox.c1 } };
    toastSuccess(m.data_table_copied_cells({ n: cells.length * cols.length }));
    return { tsv: toTsv(rows), html: toHtmlTable(rows) };
  }
  /** Async Clipboard API fallback — only reachable from a keydown handler
   *  (Ctrl+Shift+C), since that isn't a native `copy` event and so has no
   *  `ClipboardEvent.clipboardData` to write into directly. */
  async function writeClipboard(tsv: string, html: string) {
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([tsv], { type: 'text/plain' }),
            'text/html': new Blob([html], { type: 'text/html' }),
          }),
        ]);
        return;
      }
      await navigator.clipboard?.writeText(tsv);
    } catch {
      // Best effort — clipboard permission can be denied; the selection/toast
      // already reflect the attempt, nothing further to recover here.
    }
  }
  async function copySelectionWithHeader() {
    const payload = prepareCopyPayload(true);
    if (payload) await writeClipboard(payload.tsv, payload.html);
  }
  /** Native `copy` event — fires for Ctrl/Cmd+C AND the browser's own
   *  Edit/context-menu "Copy", so both are covered without duplicating the
   *  TSV/HTML building. */
  function onGridCopy(e: ClipboardEvent) {
    const payload = prepareCopyPayload(false);
    if (!payload) return;
    e.preventDefault();
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', payload.tsv);
      e.clipboardData.setData('text/html', payload.html);
    } else {
      void writeClipboard(payload.tsv, payload.html);
    }
  }
  function coercePasteValue(c: DataColumn<T>, raw: string): string | undefined {
    const t = colType(c);
    if (t === 'boolean') {
      const v = raw.trim().toLowerCase();
      if (v === 'true' || v === '1') return 'true';
      if (v === 'false' || v === '0') return 'false';
      return undefined;
    }
    if (t === 'number') {
      const n = Number(raw.replace(/,/g, '').trim());
      return Number.isFinite(n) ? String(n) : undefined;
    }
    if (t === 'select') {
      const opt = c.options?.().find((o) => o.label === raw || o.value === raw);
      return opt?.value;
    }
    return raw;
  }
  /** Paste into the range anchored at `sel` — a single clipboard value
   *  repeats over the whole selection (Excel); a 2D block writes from the
   *  anchor. Read-only columns and blocked rows are skipped and counted. */
  function onGridPaste(e: ClipboardEvent) {
    if (!onSaveRow || !sel || !selBox) return;
    const text = e.clipboardData?.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    const parsed = parseTsv(text);
    if (!parsed.length) return;
    const single = parsed.length === 1 && parsed[0].length === 1 ? parsed[0][0] : null;
    const cols = visibleColumns.slice(selBox.c0, selBox.c1 + 1);
    const rEnd = single != null ? selBox.r1 : selBox.r0 + parsed.length - 1;
    const batch: { r: number; changes: EditDraft }[] = [];
    let applied = 0,
      skipped = 0;
    for (let r = selBox.r0; r <= rEnd; r++) {
      const fr = flatRows[r];
      if (!fr || blockedRows.has(fr.id)) {
        skipped += cols.length;
        continue;
      }
      const srcRow = single != null ? null : parsed[r - selBox.r0];
      const changes: EditDraft = {};
      cols.forEach((c, ci) => {
        const raw = single ?? srcRow?.[ci];
        if (raw === undefined) return;
        if (!colEditable(c)) {
          skipped++;
          return;
        }
        const coerced = coercePasteValue(c, raw);
        if (coerced === undefined) {
          skipped++;
          return;
        }
        changes[c.key] = coerced;
        applied++;
      });
      if (Object.keys(changes).length) batch.push({ r, changes });
    }
    if (batch.length) void saveCells(batch);
    toastSuccess(
      skipped > 0
        ? m.data_table_pasted_cells_skipped({ n: applied, m: skipped })
        : m.data_table_pasted_cells({ n: applied }),
    );
  }

  const autofocus = (root: HTMLElement) => {
    // Let the mounted control install its focus handler first. For NumberInput,
    // focusing during the attachment itself can leave Zag in its idle state.
    queueMicrotask(() => {
      if (!root.isConnected) return;
      const el =
        root instanceof HTMLInputElement || root instanceof HTMLSelectElement
          ? root
          : (root.querySelector<HTMLElement>('select, input') ?? root);
      el.focus();
      if (
        el instanceof HTMLInputElement &&
        el.type === 'text' &&
        el.getAttribute('role') !== 'spinbutton'
      )
        el.select();
    });
  };

  // Fill handle: drag the selection's corner up/down; the selected block is
  // repeated into every row the drag covers (Excel copy-fill; no series
  // extrapolation). Row hit-testing uses elementFromPoint so it works through
  // the virtualizer — a target row must be rendered, which a drag inside the
  // scroll pane guarantees.
  function startFill(e: PointerEvent) {
    if (!selBox) return;
    e.preventDefault();
    e.stopPropagation();
    fillTo = selBox.r1;
  }
  function onFillMove(e: PointerEvent) {
    if (fillTo == null) return;
    const tr = document
      .elementFromPoint(e.clientX, e.clientY)
      ?.closest<HTMLElement>('[data-row-index]');
    if (tr) fillTo = Number(tr.dataset.rowIndex);
  }
  function onFillEnd() {
    if (fillTo == null || !selBox || !fillBox) return;
    const box = selBox,
      to = fillBox;
    fillTo = null;
    const n = box.r1 - box.r0 + 1;
    const cols = visibleColumns.slice(box.c0, box.c1 + 1).filter(colEditable);
    const batch: { r: number; changes: EditDraft }[] = [];
    for (let r = to.r0; r <= to.r1; r++) {
      if (r >= box.r0 && r <= box.r1) continue;
      const src = flatRows[box.r0 + ((((r - box.r0) % n) + n) % n)];
      const dst = flatRows[r];
      if (!src || !dst) continue;
      const changes: EditDraft = {};
      for (const c of cols) {
        const v = cellStr(src, c);
        if (v !== cellStr(dst, c)) changes[c.key] = v;
      }
      batch.push({ r, changes });
    }
    sel = { a: { r: to.r0, c: box.c0 }, b: { r: to.r1, c: box.c1 } };
    void saveCells(batch);
  }
  const fillable = $derived(
    !!selBox && !editing && visibleColumns.slice(selBox.c0, selBox.c1 + 1).every(colEditable),
  );

  function fmtDate(v: unknown): string {
    const d = v instanceof Date ? v : typeof v === 'string' && v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(appLocale()) : '—';
  }

  // ── Export ──────────────────────────────────────────────────────────────────
  let exportOpen = $state(false);
  const exportColumns = $derived(columns.filter((c) => c.exportable !== false));
  const exportDialogCols = $derived(
    exportColumns.map((c) => ({
      key: c.key,
      label: colLabel(c),
      default: c.exportDefault ?? !hidden.has(c.key),
    })),
  );
  function handleExport(format: 'csv' | 'xlsx', keys: string[]) {
    if (server?.onExport) {
      server.onExport(format, keys);
      return;
    }
    const cols = exportColumns.filter((c) => keys.includes(c.key));
    const val = (c: DataColumn<T>, row: T): string | number => {
      if (c.exportValue) return c.exportValue(row);
      const v = acc(c)(row);
      return v == null ? '' : typeof v === 'number' ? v : String(v);
    };
    const rows: Rows = [
      cols.map((c) => colLabel(c)),
      ...view.map((row) => cols.map((c) => val(c, row))),
    ];
    const stamp = new Date().toISOString().slice(0, 10);
    const name = `${exportName}-${stamp}.${format}`;
    if (format === 'csv') downloadCsv(name, rows);
    else downloadXlsx(name, rows);
  }

  const colSpan = $derived(visibleColumns.length + (selectable ? 1 : 0) + (expandEnabled ? 1 : 0));
  /** Same gate the trailing add-column cell and (formerly) the toolbar
   *  "+ Add column" button used: custom properties are wired up AND the
   *  viewer can manage them. */
  const addColShown = $derived(customEnabled && !!customBundle?.canManage);
  /** Every rendered column, including the trailing spacer, actions and
   *  add-column cells. */
  const spanAll = $derived(colSpan + 1 + (rowActions ? 1 : 0) + (addColShown ? 1 : 0));
  /** The table's min-width. Every fixed <col> counts: one left out is paid for by the fill column
   *  in a narrow pane (fixed layout), which then clips its text and links instead of scrolling. */
  const totalWidth = $derived(
    (selectable ? SEL_W : 0) +
      (expandEnabled ? EXP_W : 0) +
      visibleColumns.reduce((s, c, i) => s + dataWidth(c, i), 0) +
      (rowActions ? ACT_W : 0) +
      (addColShown ? ADD_COL_W : 0),
  );
  function cellAlign(a?: string) {
    return a === 'right' ? 'text-right' : a === 'center' ? 'text-center' : 'text-left';
  }
  /** Header/cell inline style: the reorder drag transform plus a frozen `left`. */
  function colStyle(c: DataColumn<T>, i: number): string | undefined {
    const parts = [
      hdrDrag?.active && hdrDrag.key === c.key ? `transform:translateX(${hdrDrag.dx}px)` : '',
      i < stickyLefts.length ? `left:${stickyLefts[i]}px` : '',
    ].filter(Boolean);
    return parts.length ? parts.join(';') : undefined;
  }
  const showColMenu = $derived(
    columnMenuOn && columns.some((c) => c.hideable !== false || reorderOn),
  );
  const bulkShown = $derived(bulkOn && !!bulkActions?.length);
  const addShown = $derived(addOn && (!!addMenu?.length || !!onAdd));
  const footerShown = $derived(footer && visibleColumns.some((c) => aggList(c).length > 0));
  const rootStyle = $derived(
    [`--dt-row-h:${rowH}px`, fixedHeight ? `height:${fixedHeight}` : '', styleProp ?? '']
      .filter(Boolean)
      .join(';'),
  );
  const rootClass = $derived(
    [
      'dt-root flex flex-col min-h-0',
      fixedHeight ? '' : heightMode === 'fit' ? 'dt-plain' : 'h-full',
      rowDensity === 'compact'
        ? 'dt-compact'
        : rowDensity === 'comfortable'
          ? 'dt-comfortable'
          : '',
      hasStickyCells ? 'dt-has-sticky' : '',
      rowActionsMode === 'always' ? 'dt-actions-always' : '',
      className,
    ]
      .filter(Boolean)
      .join(' '),
  );

  // One session cache per app shell. Explicit URL/bound state remains the
  // initial source; restore only for this exact route and stable table id.
  const viewMemory = useViewMemory();
  const peekTable = inPeek();
  let viewOwner = preferenceOwner();
  $effect.pre(() => {
    const next = preferenceOwner();
    if (next === viewOwner) return;
    viewOwner = next;
    untrack(() => {
      selectedIds = new Set();
      expanded = new Set();
      filters = {};
      advanced = null;
      search = '';
      rowMenu = null;
    });
  });
  onMount(() => {
    if (!viewMemory || (variant === 'plain' && !(tableId || storageKey))) return;
    const descriptor = columns.map((column) => column.key).join(',');
    const slot =
      !tableId && !storageKey
        ? viewMemory.claim(
            `${page.url.pathname}:${peekTable ? (page.state.peek?.href ?? 'peek') : 'page'}:${descriptor}`,
          )
        : undefined;
    const identity = tableId ?? storageKey ?? `module:${descriptor}:${slot?.id ?? 0}`;
    const owner = preferenceOwner();
    const key = () =>
      `table:${viewKey(page.url)}:${peekTable ? (page.state.peek?.href ?? 'peek') : 'page'}:${identity}`;
    type Remembered = {
      search: string;
      sort: typeof sort;
      filters: typeof filters;
      advanced: typeof advanced;
      selected: string[];
      expanded: string[];
      groupValue: string;
      openChips: string[];
      advancedOpen: boolean;
      selectionMode: RowSelectionMode;
      top: number;
      left: number;
    };
    const remembered = viewMemory.read<Remembered>(owner, key());
    if (remembered) {
      search = remembered.search;
      sort = structuredClone(remembered.sort);
      filters = structuredClone(remembered.filters);
      advanced = structuredClone(remembered.advanced);
      selectedIds = new Set(remembered.selected);
      expanded = new Set(remembered.expanded);
      groupValue = remembered.groupValue;
      openChips = remembered.openChips;
      advancedOpen = remembered.advancedOpen;
      rowSelectionMode = remembered.selectionMode;
      void tick().then(() => {
        if (preferenceOwner() !== owner || !wrapperEl) return;
        wrapperEl.scrollTop = remembered.top;
        wrapperEl.scrollLeft = remembered.left;
      });
    }
    const capture = () => {
      if (preferenceOwner() !== viewOwner) return;
      viewMemory.write<Remembered>(preferenceOwner(), key(), {
        search,
        sort: $state.snapshot(sort),
        filters: $state.snapshot(filters),
        advanced: $state.snapshot(advanced),
        selected: [...selectedIds],
        expanded: [...expanded],
        groupValue,
        openChips: [...openChips],
        advancedOpen,
        selectionMode: rowSelectionMode,
        top: wrapperEl?.scrollTop ?? 0,
        left: wrapperEl?.scrollLeft ?? 0,
      });
    };
    // Capture before SvelteKit changes page.url or destroys the old page.
    const unregister = viewMemory.register(capture);
    return () => {
      unregister();
      slot?.release();
    };
  });
</script>

{#snippet aggIcon(mode: AggMode)}
  {#if mode === 'sum'}<Sigma size={iconSizes.xs} />{:else if mode === 'avg'}<Divide
      size={iconSizes.xs}
    />{:else}<Hash size={iconSizes.xs} />{/if}
{/snippet}

<svelte:document
  onpointermove={fillTo != null ? onFillMove : dragging ? onSelDragMove : undefined}
  onpointerup={fillTo != null ? onFillEnd : dragging ? onSelDragEnd : undefined}
  onpointerdown={onDocPointerDown}
  onkeydown={onDocKeydown}
  oncontextmenu={onDocContextMenu}
/>

<div class={rootClass} style={rootStyle} data-component="data-table" {...rest}>
  {#if failed.size > 0}
    <div class="flex items-center gap-2 p-2 t-caption" role="status">
      <span
        >{conflictRows.size
          ? m.asyncAction_conflict()
          : blockedRows.size
            ? m.asyncAction_unknown()
            : m.asyncAction_failed()}</span
      >
      {#if blockedRows.size}
        <Button variant="secondary" size="sm" onclick={() => window.location.reload()}
          >{m.asyncAction_reload()}</Button
        >
      {/if}
    </div>
  {/if}
  {#if customProjectionFailed}
    <div class="flex items-center gap-2 p-2 t-caption" role="status">
      <span>{m.custom_columns_saved_refresh_failed()}</span>
      <Button variant="secondary" size="sm" onclick={() => void refreshCustomProjection()}>
        {m.asyncAction_retry()}
      </Button>
    </div>
  {/if}
  <!-- Toolbar (compact, SAP-style: inline search + icon actions with tooltips) -->
  {#if searchOn || exportOn || addShown || showColMenu || toolbar || actions || bulkShown || customEnabled || canSwitchOpenMode || filterBarOn}
    <div class="dt-toolbar view-toolbar" data-action-scope="collection">
      {#if searchOn}
        <CompactSearch
          class="dt-search"
          bind:inputRef={searchInputEl}
          bind:value={search}
          oninput={() => server && emitSearchQuery()}
          placeholder={searchPlaceholder ?? m.data_table_search()}
        />
      {/if}
      {#if selectedIds.size > 0}
        <span class="dt-count text-link" role="status" aria-live="polite">
          {hasHiddenSelection
            ? m.data_table_selected_hidden({
                n: selectionCounts.total,
                hidden: selectionCounts.hidden,
              })
            : m.data_table_selected({ n: selectionCounts.total })}
        </span>
        {#if server?.onSelectAllMatching && allSelected && selectedIds.size < server.total}
          <Button
            variant="ghost"
            size="xs"
            class="dt-tool"
            disabled={selectingAllMatching}
            onclick={selectAllMatching}
          >
            {m.data_table_select_all_matching({ n: server.total })}
          </Button>
        {/if}
      {:else if server}
        <!-- server-mode range/total renders as the pager label below -->
      {:else}
        <span class="dt-count tabular-nums">
          {#if filterActive}{m.data_table_showing({
              shown: view.length,
              total: data.length,
            })}{:else}{m.data_table_rows({ total: data.length })}{/if}
        </span>
      {/if}
      {#if server}
        {#if server.infinite}
          <span class="dt-count tabular-nums">
            {data.length} / {server.total}
          </span>
        {:else}
          <div class="flex items-center gap-1">
            <Button
              variant="secondary"
              size="icon"
              type="button"
              class="!h-[var(--control-height-xs)] !w-6"
              disabled={!serverCanPrev}
              aria-label={m.a11y_previous_page()}
              onclick={() => goToServerPage(serverPage - 1)}
            >
              <ChevronLeft size={iconSizes.xs} />
            </Button>
            <span class="dt-count tabular-nums">
              {serverRangeStart}–{serverRangeEnd} / {server.total}
            </span>
            <Button
              variant="secondary"
              size="icon"
              type="button"
              class="!h-[var(--control-height-xs)] !w-6"
              disabled={!serverCanNext}
              aria-label={m.a11y_next_page()}
              onclick={() => goToServerPage(serverPage + 1)}
            >
              <ChevronRight size={iconSizes.xs} />
            </Button>
          </div>
        {/if}
      {/if}

      {@render toolbar?.()}

      <div class="ml-auto flex items-center gap-1">
        {@render actions?.()}
        {#if exportOn}
          <!-- Export takes an ACTION (produces a file) rather than changing how
               the table is viewed, so it sits outside the view-tools segment
               (owner directive 2026-09-29). -->
          <Tooltip label={m.data_table_export()} asChild>
            {#snippet children(p)}
              <Button
                variant="ghost"
                size="xs"
                shape="icon"
                {...p}
                class="dt-tool"
                data-dense
                aria-label={m.data_table_export()}
                onclick={() => (exportOpen = true)}
              >
                <Download size={iconSizes.sm} />
              </Button>
            {/snippet}
          </Tooltip>
        {/if}
        {#if filterBarOn || (groupOptions && groupOptions.length > 0) || showColMenu || canSwitchOpenMode || (customEnabled && customBundle?.canManage) || options}
          <!-- View-tools segment (owner directive 2026-09-29): Filter, Group by,
               Columns and Table options all change how the table DISPLAYS rows
               (never an action), so they're grouped in one bordered pill. -->
          <div class="dt-view-tools" data-dense>
            {#if filterBarOn}
              <FilterAddMenu
                columns={filterColumnsMeta}
                onPick={pickFilter}
                onAdvanced={server ? undefined : openAdvanced}
                active={anyColumnFilter}
              />
            {/if}
            {#if groupOptions && groupOptions.length > 0}
              <!-- GroupByPicker keeps its OWN self-contained trigger recipe
                   (`.gbp-btn`, already `--control-height-xs`/`--radius-sm` —
                   same box as `.dt-tool`); that file's styles belong to a
                   concurrent slice, so no `.dt-tool` class is forwarded here. -->
              <GroupByPicker
                options={groupOptions}
                value={groupValue}
                noneLabel={groupNoneLabel}
                onChange={(v) => {
                  groupValue = v;
                  onGroupChange?.(v);
                }}
              />
            {/if}
            {#if showColMenu}
              <div class="col-wrap" bind:this={colMenuRoot}>
                <Tooltip label={m.data_table_columns()} asChild>
                  {#snippet children(p)}
                    <Button
                      variant="ghost"
                      size="xs"
                      shape="icon"
                      {...p}
                      class={`dt-tool${hidden.size > 0 ? ' active-col' : ''}`}
                      aria-label={m.data_table_columns()}
                      aria-expanded={colMenuOpen}
                      onclick={() => (colMenuOpen = !colMenuOpen)}
                    >
                      <Columns3 size={iconSizes.sm} />
                    </Button>
                  {/snippet}
                </Tooltip>
                {#if colMenuOpen}
                  <div use:floatingLayer class="col-menu">
                    <div class="col-menu-h">{m.data_table_columns_heading()}</div>
                    {#each orderedColumns as c (c.key)}
                      {@const canHide = c.hideable !== false}
                      <!-- svelte-ignore a11y_no_static_element_interactions -->
                      <div
                        class="col-item"
                        class:dragging={menuDragKey === c.key}
                        draggable={reorderOn}
                        ondragstart={reorderOn ? () => (menuDragKey = c.key) : undefined}
                        ondragover={reorderOn ? (e) => e.preventDefault() : undefined}
                        ondrop={reorderOn ? () => onMenuDrop(c.key) : undefined}
                      >
                        {#if reorderOn}<GripVertical size={iconSizes.xs} class="col-grip" />{/if}
                        <Button
                          variant="ghost"
                          size="xs"
                          class="col-check-btn"
                          disabled={!canHide}
                          aria-label={colLabel(c)}
                          onclick={() => canHide && toggleHidden(c.key)}
                        >
                          <span class="col-check" class:on={!hidden.has(c.key)}>
                            {#if !hidden.has(c.key)}<Check size={iconSizes.xs} />{/if}
                          </span>
                          <span class="col-label">{colLabel(c)}</span>
                        </Button>
                      </div>
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}
            {#if canSwitchOpenMode || (customEnabled && customBundle?.canManage) || options}
              <!-- Table options (spec 2026-09-29 table-toolbar): the ⚙ no longer
                   jumps straight into the custom-property manager — it opens a
                   menu of table-level settings, one of which links to that
                   manager. Trigger content is a plain span, not a Button: it
                   renders INSIDE the Popover's own trigger element, and nesting
                   a real button tag there would be invalid HTML (see Dropdown's
                   add-menu for the same idiom). -->
              <Popover placement="bottom-end" label={m.data_table_options()}>
                {#snippet trigger()}
                  <Tooltip label={m.data_table_options()}>
                    {#snippet children()}
                      <span class="dt-tool" aria-label={m.data_table_options()}>
                        <Settings2 size={iconSizes.sm} />
                      </span>
                    {/snippet}
                  </Tooltip>
                {/snippet}
                {#snippet children()}
                  <div class="dt-options-menu">
                    <div class="dt-options-head">
                      <div class="col-menu-h">{m.data_table_options()}</div>
                      {#if canSwitchOpenModeOrg}
                        <!-- Kebab: every change above is FOR THE VIEWER ONLY;
                             this is the one explicit org-wide action, gated on
                             the same `settings:manage` capability that grants
                             admin/manager/owner roles write access to
                             /settings/tables. -->
                        <Dropdown
                          items={[{ value: 'apply-org', label: m.data_table_options_apply_org() }]}
                          onSelect={() => void applyOpenModeOrg()}
                        >
                          {#snippet trigger()}
                            <span
                              class="dt-tool dt-opt-kebab"
                              aria-label={m.data_table_options_apply_org()}
                            >
                              <MoreHorizontal size={iconSizes.sm} />
                            </span>
                          {/snippet}
                        </Dropdown>
                      {/if}
                    </div>
                    {#if options}
                      <div class="col-menu-h">{m.data_table_options_view()}</div>
                      <div class="dt-opt-block">{@render options()}</div>
                      {#if canSwitchOpenMode || (customEnabled && customBundle?.canManage)}<div
                          class="col-menu-div"
                        ></div>{/if}
                    {/if}
                    {#if canSwitchOpenMode}
                      <div class="col-menu-h">{m.record_peek_open_in()}</div>
                      <SegmentedControl
                        class="col-open-in"
                        aria-label={m.record_peek_open_in()}
                        value={resolvedOpenMode}
                        items={OPEN_MODES.map((v) => ({ value: v, label: OPEN_MODE_LABEL[v]() }))}
                        onValueChange={(v) => setOpenMode(v)}
                      />
                    {/if}
                    {#if customEnabled && customBundle?.canManage}
                      {#if canSwitchOpenMode}<div class="col-menu-div"></div>{/if}
                      <div class="col-menu-h">{m.data_table_options_properties()}</div>
                      <Button
                        variant="ghost"
                        size="xs"
                        class="dt-opt-row"
                        onclick={() => void openCustomManager()}
                      >
                        <Settings2 size={iconSizes.xs} />
                        {m.custom_columns_manage_title()}
                      </Button>
                    {/if}
                  </div>
                {/snippet}
              </Popover>
            {/if}
          </div>
        {/if}
        {#if addShown && addMenu?.length}
          <!-- Menu form of the add affordance: the + opens a Dropdown of typed
               create actions (e.g. stock movement kinds) instead of one onAdd. -->
          <Dropdown items={addMenu} onSelect={(v) => onAddSelect?.(v)}>
            {#snippet trigger()}
              <span
                class="dt-tool dt-tool-primary"
                data-dense
                title={addLabel ?? m.data_table_add()}
              >
                <Plus size={iconSizes.md} aria-hidden="true" />
                <span class="sr-only">{addLabel ?? m.data_table_add()}</span>
              </span>
            {/snippet}
          </Dropdown>
        {:else if addShown && onAdd}
          <Tooltip label={addLabel ?? m.data_table_add()} asChild>
            {#snippet children(p)}
              <Button
                variant="primary"
                size="xs"
                shape="icon"
                {...p}
                data-dense
                aria-label={addLabel ?? m.data_table_add()}
                disabled={addDisabled}
                onclick={onAdd}
              >
                <Plus size={iconSizes.sm} />
              </Button>
            {/snippet}
          </Tooltip>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Active-filter chips: one removable chip per live (or just-picked)
       column filter, one advanced-rules chip when `advanced` has rules, plus
       any chip the caller appends, plus Clear all. Hidden entirely when
       nothing is filtered, so an unfiltered table looks exactly as it did
       before. -->
  {#if chipBarShown}
    <div class="dt-chips">
      {#each filterChipList as chip (chip.key)}
        <FilterChip
          label={colLabel(chip.col)}
          kind={chip.kind}
          options={chip.kind === 'enum' ? enumOptionsOf(chip.col) : []}
          value={filters[chip.key] ?? emptyFilter(chip.kind)}
          onValue={(v) => setFilterValue(chip.key, v)}
          onRemove={() => removeChip(chip.key)}
          optionIcon={chip.col.filter?.icon ? filterOptionIcon : undefined}
          open={chipOpenState[chip.key] ?? false}
        />
      {/each}
      {#if advanced && advancedActive}
        {@const advGroup = advanced}
        <div class="dt-adv-chip">
          <Popover
            bind:open={advancedOpen}
            placement="bottom"
            labelledBy="{instanceId}-adv-trigger"
          >
            {#snippet trigger()}
              <span class="dt-adv-trigger" id="{instanceId}-adv-trigger">
                <ListFilter size={iconSizes.xs} />
                <span
                  >{advGroup.items.length === 1
                    ? m.data_table_filter_rule_one()
                    : m.data_table_filter_rules({ n: advGroup.items.length })}</span
                >
              </span>
            {/snippet}
            <AdvancedFilterBuilder
              group={advGroup}
              columns={filterColumnsMeta}
              onChange={(next) => {
                advanced = next;
                requery();
              }}
              onDelete={() => {
                advanced = null;
                advancedOpen = false;
                requery();
              }}
            />
          </Popover>
        </div>
      {/if}
      {@render chips?.()}
      {#if filterChipList.length > 0 || advancedActive}
        <Button variant="ghost" size="xs" class="dt-chip-clear" onclick={clearFilters}>
          {m.data_table_filters_clear_all()}
        </Button>
      {/if}
    </div>
  {/if}

  <!-- Table -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!-- Dense surface (spec 013 A): rows keep their xs controls on touch; every row
       action is also reachable through the row menu / grid keyboard model. -->
  <div
    class="flex-1 min-h-0 dt-scroll {heightMode === 'fit' ? 'overflow-x-auto' : 'overflow-auto'}"
    data-dense
    class:scrolled-x={scrolledX}
    class:dt-dragging={dragging}
    tabindex={gridMode ? 0 : undefined}
    role={gridRole ? 'grid' : undefined}
    aria-label={gridRole ? ariaLabel : undefined}
    aria-rowcount={gridRole ? flatItems.length + 1 : undefined}
    aria-colcount={gridRole
      ? visibleColumns.length +
        (selectable ? 1 : 0) +
        (expandEnabled ? 1 : 0) +
        (rowActions ? 1 : 0) +
        (addColShown ? 1 : 0)
      : undefined}
    aria-activedescendant={gridRole ? activeDescendant : undefined}
    bind:this={wrapperEl}
    onscroll={onTableScroll}
    onkeydown={onGridKeydown}
    onfocusin={trackCellControl}
    onfocusout={trackCellControl}
    oncopy={onGridCopy}
    onpaste={onGridPaste}
    {@attach gridAttachment}
    {@attach gridTabStops}
  >
    {#if hasError}
      <div class="flex items-center justify-center h-full p-8" role="status">
        {#if errorContent}
          {@render errorContent(error)}
        {:else}
          {#snippet retryAction()}
            {#if onRetry}
              <Button variant="secondary" size="sm" onclick={onRetry}
                >{m.asyncAction_retry()}</Button
              >
            {/if}
          {/snippet}
          <EmptyState
            compact
            tone="error"
            title={error instanceof Error && error.message ? error.message : m.data_table_error()}
            action={onRetry ? retryAction : undefined}
          />
        {/if}
      </div>
    {:else if loading && data.length === 0}
      <!-- Skeleton rows, not a spinner: the shape of the answer is already known,
           and a row-height placeholder keeps the pane from collapsing. -->
      <div class="dt-skeleton" role="status" aria-busy="true" aria-label={m.data_table_loading()}>
        {#each Array.from({ length: Math.max(1, loadingRows) }) as _, i (i)}
          <div class="dt-skeleton-row"><Skeleton height="var(--dt-row-h)" /></div>
        {/each}
      </div>
    {:else if data.length === 0}
      <div class="flex items-center justify-center h-full p-8">
        {#if empty}
          {@render empty()}
        {:else}
          <EmptyState compact title={emptyMessage ?? m.data_table_empty()} />
        {/if}
      </div>
    {:else}
      <table
        role={gridMode ? 'presentation' : undefined}
        aria-label={gridMode ? undefined : ariaLabel}
        bind:this={tableEl}
        class="dt-table text-sm"
        class:dragging={hdrDrag?.active}
        style="width:100%; min-width:{totalWidth}px"
      >
        <colgroup>
          {#if selectable}<col style="width:{SEL_W}px" />{/if}
          {#if expandEnabled}<col style="width:{EXP_W}px" />{/if}
          {#each visibleColumns as c, i (c.key)}
            {#if c.fill}<col />{:else}<col style="width:{dataWidth(c, i)}px" />{/if}
          {/each}
          <!-- spacer: absorbs leftover width when the table is narrower than the pane;
					     collapses to 0 (min-width forces horizontal scroll) when it overflows.
					     A `fill` column takes that role instead. Rendered BEFORE the actions
					     column so actions is always the table's true last column — a spacer
					     after it would steal the visual "flush right" spot from the sticky cell. -->
          {#if !hasFill}<col />{/if}
          {#if rowActions}<col style="width:{ACT_W}px" />{/if}
          {#if addColShown}<col style="width:{ADD_COL_W}px" />{/if}
        </colgroup>
        <thead
          class="sticky top-0 bg-bg/95 backdrop-blur z-[var(--layer-sticky)]"
          bind:this={theadEl}
        >
          <tr
            role={gridMode ? 'row' : undefined}
            class="text-left t-caption border-b border-[var(--hairline)]"
          >
            {#if selectable}
              <th
                role={gridMode ? 'columnheader' : undefined}
                id={`${instanceId}-head-@select`}
                class="dt-th px-3 py-2"
              >
                <Button
                  variant="ghost"
                  size="xs"
                  class={`dt-check is-master${allSelected ? ' on' : ''}${someSelected ? ' ind' : ''}`}
                  role="checkbox"
                  aria-checked={someSelected ? 'mixed' : allSelected}
                  aria-label={m.data_table_select_all()}
                  onclick={toggleAll}
                >
                  {#if someSelected}<Minus size={iconSizes.xs} />{:else if allSelected}<Check
                      size={iconSizes.xs}
                    />{/if}
                </Button>
              </th>
            {/if}
            {#if expandEnabled}<th
                role={gridMode ? 'columnheader' : undefined}
                id={`${instanceId}-head-@expand`}
                class="dt-th"
              ></th>{/if}
            {#each visibleColumns as c, i (c.key)}
              {@const sortEntry = sortOf(c.key)}
              {@const sorted = !!sortEntry}
              {@const sortRank = sort.length > 1 ? sort.indexOf(sortEntry!) + 1 : 0}
              {@const aggs = aggList(c)}
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <th
                role={gridMode ? 'columnheader' : undefined}
                id={`${instanceId}-head-${encodeURIComponent(c.key)}`}
                data-col={c.key}
                aria-sort={sort[0]?.key === c.key
                  ? sortEntry?.dir === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : undefined}
                class="dt-th px-3 py-2 font-medium {cellAlign(c.align)} {c.headerClass ?? ''}"
                class:dragging={hdrDrag?.active && hdrDrag.key === c.key}
                class:drop-before={dropTarget?.key === c.key && dropTarget.side === 'before'}
                class:drop-after={dropTarget?.key === c.key && dropTarget.side === 'after'}
                class:dt-frozen={i < stickyLefts.length}
                class:dt-frozen-last={i === stickyLefts.length - 1}
                style={colStyle(c, i)}
                onpointerdown={(e) => onHeaderPointerDown(c, e)}
                oncontextmenu={(e) => openCtx(c, e)}
              >
                {#if reorderOn}<GripVertical size={iconSizes.xs} class="grip" />{/if}
                {#if sortRank > 1}<span class="sr-only"
                    >{m.design_sort_rank({ rank: sortRank })}</span
                  >{/if}
                <!-- Aggregates stack ABOVE the title; the title stays pinned to the
								     cell bottom (dt-th vertical-align:bottom) so every column's title
								     lines up regardless of how many aggregates it shows. -->
                {#if aggs.length}
                  <div class="dt-agg-row">
                    {#each aggs as a (a.mode)}
                      <span class="dt-agg" title={a.mode}>{a.value}{@render aggIcon(a.mode)}</span>
                    {/each}
                  </div>
                {/if}
                <div
                  class="flex items-center gap-1 {c.align === 'right'
                    ? 'justify-end'
                    : c.align === 'center'
                      ? 'justify-center'
                      : ''}"
                >
                  {#if c.filter}
                    <ColumnFilter
                      label={colLabel(c)}
                      kind={filterKindOf(c)}
                      options={c.filter.options?.() ?? []}
                      selected={filterSet(c.key)}
                      value={filters[c.key] ?? null}
                      align={c.filter.align ?? (c.align === 'right' ? 'right' : 'left')}
                      optionIcon={c.filter.icon ? filterOptionIcon : undefined}
                      onSelect={(s) => setFilter(c.key, s)}
                      onValue={(v) => setFilterValue(c.key, v)}
                    />
                  {:else if headers?.[c.key]}
                    {@render headers[c.key](c)}
                  {:else if c.customHeader && headerCell}
                    {@render headerCell(c)}
                  {:else if c.sortable !== false}
                    <Button
                      variant="ghost"
                      size="xs"
                      class={`sort-h${sorted ? ' active' : ''}`}
                      onclick={(e: MouseEvent) => toggleSort(c, e.shiftKey)}
                    >
                      <span class="dt-hlabel" title={colLabel(c)}>{colLabel(c)}</span>
                      {#if sortEntry}
                        {#if sortEntry.dir === 'asc'}<ArrowUp
                            size={iconSizes.xs}
                          />{:else}<ArrowDown size={iconSizes.xs} />{/if}
                        {#if sortRank}<span class="dt-sort-rank">{sortRank}</span>{/if}
                      {:else}<ChevronsUpDown size={iconSizes.xs} class="dim" />{/if}
                    </Button>
                  {:else}
                    <span class="dt-hlabel" title={colLabel(c)}>{colLabel(c)}</span>
                  {/if}
                </div>
                {#if resizable && c.resizable !== false}
                  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -- focusable separator exposes the WAI-ARIA window-splitter keyboard contract -->
                  <span
                    role="separator"
                    tabindex="0"
                    aria-orientation="vertical"
                    aria-label={m.design_resize_column({ label: colLabel(c) })}
                    aria-valuemin={64}
                    aria-valuemax={1200}
                    aria-valuenow={Math.round(dataWidth(c, i))}
                    onkeydown={(e) => resizeByKey(c, i, e)}
                    class="dt-resize"
                    class:resizing={resizeKey === c.key}
                    onpointerdown={(e) => onResizeDown(c, i, e)}
                    ondblclick={(e) => autoFitColumn(c, e)}
                    title={m.data_table_fit_column()}
                  ></span>
                {/if}
              </th>
            {/each}
            {#if !hasFill}<th
                role={gridMode ? 'presentation' : undefined}
                class="dt-th"
                aria-hidden="true"
              ></th>{/if}
            {#if rowActions}
              <th
                role={gridMode ? 'columnheader' : undefined}
                id={`${instanceId}-head-@actions`}
                class="dt-th dt-act"><span class="sr-only">{m.data_table_row_actions()}</span></th
              >
            {/if}
            {#if addColShown}
              <th
                role={gridMode ? 'columnheader' : undefined}
                id={`${instanceId}-head-@add`}
                class="dt-th dt-add-col"
              >
                <Tooltip label={m.custom_columns_add()} asChild>
                  {#snippet children(p)}
                    <Button
                      {...p}
                      variant="ghost"
                      size="xs"
                      aria-label={m.custom_columns_add()}
                      onclick={() => void openCustomManager(null, true)}
                    >
                      <Plus size={iconSizes.xs} />
                      {m.custom_columns_add()}
                    </Button>
                  {/snippet}
                </Tooltip>
              </th>
            {/if}
          </tr>
        </thead>
        <tbody>
          {#if view.length === 0}
            <tr role={gridMode ? 'row' : undefined}
              ><td
                role={gridMode ? 'gridcell' : undefined}
                colspan={spanAll}
                class="px-4 py-8 text-center t-caption text-muted-foreground"
                >{m.data_table_no_match()}</td
              ></tr
            >
          {:else if rowVirt || !virtualizeOn}
            {@const vItems = rowVirt
              ? rowVirt.getVirtualItems()
              : flatItems.map((fi, index) => ({ index, key: fi.key, start: 0, end: 0 }))}
            <!-- Spacer rows (not absolutely-positioned <tr>s — that breaks table
						     layout/sticky-thead) absorb the space above/below the rendered
						     window so the scrollbar reflects the FULL flattened list. -->
            <tr
              role={gridMode ? 'row' : undefined}
              style="height:{vItems[0]?.start ?? 0}px"
              aria-hidden="true"
            ></tr>
            {#each vItems as vi (vi.key)}
              {@const fi = flatItems[vi.index]}
              <!-- `vItems` (the virtualizer's cached range) and `flatItems`
			         (recomputed fresh on every expand/collapse) can be one render
			         pass out of sync — the count-sync effect above settles it a
			         moment later. Skip a row `vItems` still references but
			         `flatItems` has already dropped, instead of crashing. -->
              {#if !fi}
                <!-- settles on the next render once the count-sync effect runs -->
              {:else if fi.kind === 'expanded'}
                <tr
                  role={gridMode ? 'row' : undefined}
                  class="dt-block-row"
                  data-index={vi.index}
                  {@attach measureRow}
                >
                  <td
                    role={gridMode ? 'gridcell' : undefined}
                    id={`${instanceId}-block-${encodeURIComponent(fi.key)}`}
                    colspan={spanAll}
                    class="dt-block">{@render expandedContent?.(fi.row)}</td
                  >
                </tr>
              {:else if fi.kind === 'group'}
                {@const isOpen = expanded.has(fi.id)}
                <tr
                  role={gridMode ? 'row' : undefined}
                  class="dt-group-row"
                  data-index={vi.index}
                  {@attach measureRow}
                >
                  <td
                    role={gridMode ? 'gridcell' : undefined}
                    id={`${instanceId}-block-${encodeURIComponent(fi.key)}`}
                    colspan={spanAll}
                    class="dt-group-cell"
                    data-group={fi.group.key}
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      class={`dt-exp${isOpen ? ' open' : ''}`}
                      aria-label={isOpen ? m.data_table_collapse() : m.data_table_expand()}
                      aria-expanded={isOpen}
                      onclick={(e: Event) => toggleExpand(fi.id, e)}
                    >
                      <ChevronRight size={iconSizes.sm} />
                    </Button>
                    {#if groupRow}
                      {@render groupRow(fi.group.key, fi.group.rows)}
                    {:else}
                      <span class="dt-group-label">{fi.group.label}</span>
                      <span class="dt-group-count"
                        >{m.data_table_rows({ total: fi.group.rows.length })}</span
                      >
                    {/if}
                  </td>
                </tr>
              {:else}
                {@const row = rowView(fi)}
                {@const id = fi.id}
                {@const canExpand = rowExpandable(row)}
                {@const isOpen = expanded.has(id)}
                <tr
                  role={gridMode ? 'row' : undefined}
                  id={`${instanceId}-row-${encodeURIComponent(fi.id)}`}
                  aria-rowindex={gridMode ? fi.itemIndex + 2 : undefined}
                  data-row-index={fi.rowIndex}
                  oncontextmenu={(event) => openRowMenu(row, event, event.currentTarget)}
                  ondblclick={onRowActivate ? (e) => activateRow(row, e) : undefined}
                  data-index={vi.index}
                  {@attach measureRow}
                  class="dt-row border-b border-[var(--hairline)] hover:bg-bg3 transition-colors {onRowClick ||
                  rowOpenOn
                    ? 'cursor-pointer'
                    : ''} {rowClass?.(row) ?? ''}"
                  style={rowStyle?.(row)}
                  class:child={fi.depth > 0}
                  class:focused={focusedIndex === fi.rowIndex}
                  onclick={selectable || onRowClick || rowOpenOn
                    ? (e) => handleRowClick(id, row, e)
                    : undefined}
                >
                  {#if selectable}
                    <td
                      role={gridMode ? 'gridcell' : undefined}
                      id={`${instanceId}-cell-${encodeURIComponent(id)}-@select`}
                      class="px-3 py-2"
                    >
                      <Button
                        variant="ghost"
                        size="xs"
                        class={`dt-check is-row${selectedIds.has(id) ? ' on' : ''}`}
                        role="checkbox"
                        aria-checked={selectedIds.has(id)}
                        aria-label={m.design_select_record({ label: rowLabel(row) })}
                        onclick={(e) => toggleRow(id, e)}
                      >
                        {#if selectedIds.has(id)}<Check size={iconSizes.xs} />{/if}
                      </Button>
                    </td>
                  {/if}
                  {#if expandEnabled}
                    <td
                      role={gridMode ? 'gridcell' : undefined}
                      id={`${instanceId}-cell-${encodeURIComponent(id)}-@expand`}
                      class="dt-tree-cell px-1 py-2 text-center"
                      style="--tree-depth:{fi.depth}"
                    >
                      {#if canExpand}
                        <Button
                          variant="ghost"
                          size="xs"
                          class={`dt-exp${isOpen ? ' open' : ''}`}
                          aria-label={isOpen ? m.data_table_collapse() : m.data_table_expand()}
                          onclick={(e) => toggleExpand(id, e)}
                        >
                          <ChevronRight size={iconSizes.sm} />
                        </Button>
                      {/if}
                    </td>
                  {/if}
                  {#each visibleColumns as c, ci (c.key)}
                    {@const editableHere = colEditable(c)}
                    {@const customHere = customCellCanEdit(c)}
                    {@const actionable = editableHere || customHere}
                    {@const r = fi.rowIndex}
                    {@const isEditing = !!editing && editing.r === r && editing.c === ci}
                    {@const isCustomOpen =
                      !!customOpen && customOpen.r === r && customOpen.c === ci}
                    {@const t = colType(c)}
                    {@const cs = copiedSides(r, ci, id)}
                    <td
                      role={gridMode ? 'gridcell' : undefined}
                      id={`${instanceId}-cell-${encodeURIComponent(id)}-${encodeURIComponent(c.key)}`}
                      aria-colindex={gridMode
                        ? ci + 1 + (selectable ? 1 : 0) + (expandEnabled ? 1 : 0)
                        : undefined}
                      aria-selected={gridMode ? inSel(r, ci) : undefined}
                      data-col={c.key}
                      data-editable={actionable}
                      data-r={r}
                      data-c={ci}
                      class="dt-cell px-3 py-2 {cellAlign(c.align)} {c.cellClass ?? ''}"
                      class:dt-wrap={wrap.has(c.key)}
                      class:dt-editable={actionable}
                      class:dt-sel={inSel(r, ci)}
                      class:dt-sel-focus={!!sel && sel.b.r === r && sel.b.c === ci}
                      class:dt-fillprev={inFill(r, ci) && !inSel(r, ci)}
                      class:dt-copy-t={!!cs?.t}
                      class:dt-copy-r={!!cs?.right}
                      class:dt-copy-b={!!cs?.b}
                      class:dt-copy-l={!!cs?.l}
                      class:dt-pending={pendingCells.has(cellKey(id, c.key))}
                      class:dt-failed={failed.has(cellKey(id, c.key))}
                      class:dt-editing={isEditing}
                      class:dt-frozen={ci < stickyLefts.length}
                      class:dt-frozen-last={ci === stickyLefts.length - 1}
                      style={colStyle(c, ci)}
                      onpointerdown={(e) => onCellPointerDown(r, ci, e)}
                      onclick={(e) => {
                        if (suppressNextClick) {
                          e.stopPropagation();
                          suppressNextClick = false;
                        }
                      }}
                      ondblclick={editableHere && !isEditing
                        ? () => startEdit({ r, c: ci })
                        : undefined}
                    >
                      {#if isEditing && t === 'select'}
                        <Select
                          ariaLabel={colLabel(c)}
                          size="xs"
                          selectClass="dt-inp"
                          value={editVal}
                          options={c.options?.() ?? []}
                          onchange={(v) => {
                            editVal = String(v);
                            commitEdit();
                          }}
                          onkeydown={onEditorKeydown}
                        />
                      {:else if isEditing && t === 'number'}
                        <NumberInput
                          presentation="bare"
                          ariaLabel={colLabel(c)}
                          class="dt-inp w-full {c.align === 'right' ? 'text-right' : ''}"
                          binding="draft"
                          bind:draft={editNumber}
                          step="any"
                          onkeydown={onEditorKeydown}
                          onblur={() => commitEdit()}
                          {@attach autofocus}
                        />
                      {:else if isEditing && t === 'date'}
                        <DateInput
                          presentation="bare"
                          ariaLabel={colLabel(c)}
                          class="dt-inp w-full {c.align === 'right' ? 'text-right' : ''}"
                          bind:value={editVal}
                          onkeydown={onEditorKeydown}
                          onblur={() => commitEdit()}
                          {@attach autofocus}
                        />
                      {:else if isEditing}
                        <Input
                          size="sm"
                          ariaLabel={colLabel(c)}
                          class="dt-cell-input"
                          inputClass="dt-inp w-full {c.align === 'right' ? 'text-right' : ''}"
                          bind:value={editVal}
                          onkeydown={onEditorKeydown}
                          onblur={() => commitEdit()}
                          {@attach autofocus}
                        />
                      {:else if isTitle(c) && titleColumn && titleColumn.href(row)}
                        {@const href = titleColumn.href(row)}
                        <span class="dt-title">
                          {#if !c.custom && !cells?.[c.key] && !actionable}
                            <Link
                              presentation="bare"
                              {href}
                              class="dt-title-link"
                              onclick={titleAnchorClick(href)}
                            >
                              {@render cellBody(c, row, fi, t, isCustomOpen)}
                            </Link>
                          {:else}
                            {@render cellBody(c, row, fi, t, isCustomOpen)}
                          {/if}
                          <Link
                            presentation="bare"
                            {href}
                            class="dt-open"
                            aria-label={m.data_table_open()}
                            onpointerdown={(e) => e.stopPropagation()}
                            onclick={titleAnchorClick(href)}
                          >
                            <ArrowUpRight />
                          </Link>
                        </span>
                      {:else}
                        {@render cellBody(c, row, fi, t, isCustomOpen)}
                      {/if}
                      {#if fillable && isCorner(r, ci)}
                        <!-- svelte-ignore a11y_no_static_element_interactions -->
                        <span class="dt-fill" title={m.data_table_fill()} onpointerdown={startFill}
                        ></span>
                      {/if}
                    </td>
                  {/each}
                  {#if !hasFill}<td role={gridMode ? 'presentation' : undefined} aria-hidden="true"
                    ></td>{/if}
                  {#if rowActions}
                    <!-- Sticky trailing actions cell. The wrapper swallows click
                         and pointerdown so a row action never doubles as a row
                         click (opening a drawer behind the dialog it just opened
                         is the failure every caller hand-guarded against). -->
                    <td
                      role={gridMode ? 'gridcell' : undefined}
                      id={`${instanceId}-cell-${encodeURIComponent(id)}-@actions`}
                      class="dt-cell dt-act"
                    >
                      <!-- svelte-ignore a11y_no_static_element_interactions -->
                      <!-- svelte-ignore a11y_click_events_have_key_events -->
                      <div
                        class="dt-row-actions"
                        onclick={(e) => e.stopPropagation()}
                        onpointerdown={(e) => e.stopPropagation()}
                      >
                        {@render rowActions(row)}
                      </div>
                    </td>
                  {/if}
                  {#if addColShown}<td
                      role={gridMode ? 'presentation' : undefined}
                      class="dt-cell dt-add-col"
                      aria-hidden="true"
                    ></td>{/if}
                </tr>
              {/if}
            {/each}
            {#if rowVirt}
              <tr
                role={gridMode ? 'row' : undefined}
                style="height:{rowVirt.getTotalSize() - (vItems[vItems.length - 1]?.end ?? 0)}px"
                aria-hidden="true"
              ></tr>
            {/if}
          {/if}
        </tbody>
        {#if footerShown}
          <!-- One footer row from the SAME per-column aggregate state the header
               shows, so a column that reads "sum" above also totals below. -->
          <tfoot class="dt-tfoot">
            <tr>
              {#if selectable}<td role={gridMode ? 'presentation' : undefined} class="dt-foot-cell"
                ></td>{/if}
              {#if expandEnabled}<td
                  role={gridMode ? 'presentation' : undefined}
                  class="dt-foot-cell"
                ></td>{/if}
              {#each visibleColumns as c, i (c.key)}
                {@const aggs = aggList(c)}
                <td
                  role={gridMode ? 'presentation' : undefined}
                  data-foot-col={c.key}
                  class="dt-foot-cell px-3 py-2 {cellAlign(c.align)}"
                  class:dt-frozen={i < stickyLefts.length}
                  class:dt-frozen-last={i === stickyLefts.length - 1}
                  style={colStyle(c, i)}
                >
                  {#each aggs as a (a.mode)}
                    {#if footerCell}
                      {@render footerCell(c, a.mode, a.raw)}
                    {:else}
                      <span class="dt-foot-val" title={a.mode}
                        >{a.value}{@render aggIcon(a.mode)}</span
                      >
                    {/if}
                  {/each}
                </td>
              {/each}
              {#if !hasFill}<td
                  role={gridMode ? 'presentation' : undefined}
                  class="dt-foot-cell"
                  aria-hidden="true"
                ></td>{/if}
              {#if rowActions}<td
                  role={gridMode ? 'presentation' : undefined}
                  class="dt-foot-cell dt-act"
                  aria-hidden="true"
                ></td>{/if}
              {#if addColShown}<td
                  role={gridMode ? 'presentation' : undefined}
                  class="dt-foot-cell dt-add-col"
                  aria-hidden="true"
                ></td>{/if}
            </tr>
          </tfoot>
        {/if}
      </table>
    {/if}

    <!-- Floating bulk bar (Notion-style): replaces the old toolbar kebab. A
         zero-height sticky anchor pins the pill to the bottom of THIS scroll
         pane (not the viewport) so it survives the table's own overflow
         container without a fixed backdrop. -->
    {#if showBulkBar}
      <div class="dt-bulk-anchor">
        <div
          class="dt-bulk-bar"
          role="toolbar"
          data-action-scope="selection"
          aria-label={m.data_table_bulk_actions()}
        >
          <span class="dt-bulk-count" role="status" aria-live="polite">
            {hasHiddenSelection
              ? m.data_table_selected_hidden({
                  n: selectionCounts.total,
                  hidden: selectionCounts.hidden,
                })
              : m.data_table_selected({ n: selectionCounts.total })}
          </span>
          {#if bulkEditAllCols.length}
            <span class="dt-bulk-div" aria-hidden="true"></span>
            <Popover placement="top" viewportContained labelledBy="{instanceId}-bulk-edit">
              {#snippet trigger()}
                <span class="dt-bulk-trig" id="{instanceId}-bulk-edit"
                  >{m.data_table_bulk_edit()}<ChevronDown
                    size={iconSizes.xs}
                    aria-hidden="true"
                  /></span
                >
              {/snippet}
              {#snippet children()}
                <div class="dt-bulk-edit-panel">
                  {#if hasHiddenSelection}
                    <p class="dt-bulk-note t-caption" role="status">
                      {m.data_table_bulk_hidden_disabled()}
                    </p>
                  {/if}
                  <Select
                    ariaLabel={m.data_table_bulk_edit()}
                    size="xs"
                    value={resolvedBulkEditKey ?? ''}
                    options={bulkEditAllCols.map((c) => ({ value: c.key, label: colLabel(c) }))}
                    onchange={(v) => {
                      bulkEditKey = String(v);
                      resetBulkEditDraft();
                    }}
                  />
                  {#if bulkEditColumn}
                    {#if bulkEditCustomDef}
                      {@const rules = bulkEditCustomDef.rules}
                      {#if rules.type === 'boolean'}
                        <Toggle
                          checked={bulkEditValue === 'true'}
                          label={m.data_table_bulk_edit_value()}
                          onchange={(v) => (bulkEditValue = String(v))}
                        />
                      {:else if rules.type === 'select'}
                        <Select
                          ariaLabel={m.data_table_bulk_edit_value()}
                          size="xs"
                          value={bulkEditOptions[0] ?? ''}
                          options={rules.options
                            .filter((o) => !o.archivedAt)
                            .map((o) => ({ value: o.id, label: o.label }))}
                          onchange={(v) => (bulkEditOptions = [String(v)])}
                        />
                      {:else if rules.type === 'multi_select'}
                        <div class="dt-bulk-checklist" role="listbox" aria-multiselectable="true">
                          {#each rules.options.filter((o) => !o.archivedAt) as option (option.id)}
                            {@const optSelected = bulkEditOptions.includes(option.id)}
                            <Button
                              variant="ghost"
                              size="xs"
                              class="dt-bulk-check-opt"
                              role="option"
                              aria-selected={optSelected}
                              onclick={() =>
                                (bulkEditOptions = optSelected
                                  ? bulkEditOptions.filter((v) => v !== option.id)
                                  : [...bulkEditOptions, option.id])}
                            >
                              <TagChip size="sm" name={option.label} color={option.color} />
                              {#if optSelected}<Check size={iconSizes.xs} />{/if}
                            </Button>
                          {/each}
                        </div>
                      {:else if rules.type === 'date'}
                        <DateInput
                          ariaLabel={m.data_table_bulk_edit_value()}
                          presentation="bare"
                          kind={dateRuleOptions(rules).includeTime ? 'datetime-local' : 'date'}
                          class="dt-inp"
                          bind:value={bulkEditValue}
                        />
                      {:else}
                        <Input
                          size="sm"
                          ariaLabel={m.data_table_bulk_edit_value()}
                          type={rules.type === 'number' ? 'number' : 'text'}
                          bind:value={bulkEditValue}
                        />
                      {/if}
                    {:else}
                      {@const bt = colType(bulkEditColumn)}
                      {#if bt === 'boolean'}
                        <Toggle
                          checked={bulkEditValue === 'true'}
                          label={m.data_table_bulk_edit_value()}
                          onchange={(v) => (bulkEditValue = String(v))}
                        />
                      {:else if bt === 'select'}
                        <Select
                          ariaLabel={m.data_table_bulk_edit_value()}
                          size="xs"
                          value={bulkEditValue}
                          options={bulkEditColumn.options?.() ?? []}
                          onchange={(v) => (bulkEditValue = String(v))}
                        />
                      {:else if bt === 'date'}
                        <DateInput
                          ariaLabel={m.data_table_bulk_edit_value()}
                          presentation="bare"
                          class="dt-inp"
                          bind:value={bulkEditValue}
                        />
                      {:else}
                        <Input
                          size="sm"
                          ariaLabel={m.data_table_bulk_edit_value()}
                          type={bt === 'number' ? 'number' : 'text'}
                          bind:value={bulkEditValue}
                        />
                      {/if}
                    {/if}
                  {/if}
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={!bulkEditColumn || bulkEditApplying || hasHiddenSelection}
                    onclick={applyBulkEdit}
                  >
                    {m.data_table_bulk_edit_apply()}
                  </Button>
                </div>
              {/snippet}
            </Popover>
          {/if}
          {#if showBulkTags}
            <span class="dt-bulk-div" aria-hidden="true"></span>
            <Popover placement="top" viewportContained labelledBy="{instanceId}-bulk-tags">
              {#snippet trigger()}
                <span class="dt-bulk-trig" id="{instanceId}-bulk-tags"
                  >{m.data_table_bulk_tags()}<ChevronDown
                    size={iconSizes.xs}
                    aria-hidden="true"
                  /></span
                >
              {/snippet}
              {#snippet children()}
                <div class="dt-bulk-edit-panel">
                  {#if hasHiddenSelection}
                    <p class="dt-bulk-note t-caption" role="status">
                      {m.data_table_bulk_hidden_disabled()}
                    </p>
                  {/if}
                  <TagOptionList
                    scope={tagScope!}
                    tags={bulkTagRegistry}
                    selected={bulkTagSelected}
                    disabled={hasHiddenSelection || bulkTagsApplying || !!bulkTagRetryOps}
                    ontoggle={toggleBulkTag}
                    onreconcile={loadBulkTagRegistry}
                    oncreate={(t) => (bulkTagRegistry = [...bulkTagRegistry, t])}
                    onupdate={(t) =>
                      (bulkTagRegistry = bulkTagRegistry.map((x) => (x.id === t.id ? t : x)))}
                    ondelete={(id) =>
                      (bulkTagRegistry = bulkTagRegistry.filter((x) => x.id !== id))}
                  />
                  {#if bulkTagRefreshFailed}
                    <p class="dt-bulk-note t-caption" role="status">
                      {m.asyncAction_refreshing()}
                    </p>
                  {/if}
                  {#if tagScope === 'crm' && bulkTagRetryOps?.length}
                    <p class="dt-bulk-note t-caption" role="status">
                      {m.data_table_bulk_tags_retry_notice()}
                    </p>
                  {/if}
                  <Button
                    variant="primary"
                    size="xs"
                    loading={tagScope === 'crm' && bulkTagsApplying}
                    disabled={hasHiddenSelection ||
                      (!bulkTagRetryOps && !bulkTagAdd.size && !bulkTagRemove.size) ||
                      bulkTagsApplying}
                    onclick={applyBulkTags}
                  >
                    {bulkTagRetryOps ? m.asyncAction_retry() : m.data_table_bulk_tags_apply()}
                  </Button>
                </div>
              {/snippet}
            </Popover>
          {/if}
          {#if sortedBulkActions.length}
            <span class="dt-bulk-div" aria-hidden="true"></span>
            {#each sortedBulkActions as a (a.label)}
              <Button
                variant="ghost"
                size="xs"
                class={`dt-bulk-item${a.danger ? ' danger' : ''}`}
                onclick={() => runBulk(a)}
              >
                {a.label}
              </Button>
            {/each}
          {/if}
          <span class="dt-bulk-div" aria-hidden="true"></span>
          <Button
            variant="ghost"
            size="xs"
            class="dt-bulk-clear"
            aria-label={m.data_table_bulk_clear()}
            onclick={() => emitSelection(new Set())}
          >
            <X size={iconSizes.sm} />
          </Button>
        </div>
      </div>
    {/if}
  </div>
</div>

{#snippet cellBody(
  c: DataColumn<T>,
  row: T,
  fi: { row: T; id: string },
  t: CellType,
  customCellOpen: boolean,
)}
  {@const definition = customDefinition(c.key)}
  {@const customRecordId = definition ? customProperties?.recordId(row) : null}
  {#if definition && customRecordId && customBundle && valueActions}
    {@const customUnavailable = !isCustomPropertyRecordAvailable(customBundle, customRecordId)}
    {@const propertyCell = customBundle.values[customRecordId]?.[definition.id] ?? {
      propertyId: definition.id,
      recordId: customRecordId,
      present: false,
      value: null,
      effectiveValue: definition.hasDefault ? definition.defaultValue : null,
      version: 0,
      updatedAt: null,
    }}
    {@const secondaryId =
      definition.presentation?.version === 1
        ? (definition.presentation.secondary?.propertyId ?? null)
        : null}
    {@const secondaryDefinition = secondaryId
      ? (customBundle.definitions.find((entry) => entry.id === secondaryId) ?? null)
      : null}
    {@const secondaryCell = secondaryId
      ? (customBundle.values[customRecordId]?.[secondaryId] ?? null)
      : null}
    <CustomPropertyCell
      {definition}
      cell={propertyCell}
      recordId={customRecordId}
      unavailable={customUnavailable}
      {secondaryDefinition}
      {secondaryCell}
      secondaryUnavailable={!!secondaryId && (!secondaryDefinition || !secondaryCell)}
      canEdit={customCellCanEdit(c) &&
        customBundle.canEdit &&
        (customBundle.recordAccess[customRecordId]?.canEdit ?? false)}
      actions={valueActions}
      onconfirmed={(confirmed) => confirmCustomCell(customRecordId, confirmed)}
      open={customCellOpen}
      onOpenChange={(v) => {
        if (!v) customOpen = null;
      }}
    />
  {:else if definition}
    <span title={m.custom_columns_unavailable()}>—</span>
  {:else if cells?.[c.key]}
    {@render cells[c.key](row, c, {
      canEdit: customCellCanEdit(c),
      open: customCellOpen,
      onOpenChange: (v) => {
        if (!v) customOpen = null;
      },
    })}
  {:else if c.custom && cell}
    {@render cell(row, c, {
      canEdit: customCellCanEdit(c),
      open: customCellOpen,
      onOpenChange: (v) => {
        if (!v) customOpen = null;
      },
    })}
  {:else if t === 'boolean'}
    {@const on = cellStr(fi, c) === 'true'}
    <span class="dt-bool" class:on aria-label={String(on)}
      >{#if on}<Check size={iconSizes.xs} />{/if}</span
    >
  {:else if t === 'date'}
    {fmtDate(acc(c)(row))}
  {:else if t === 'select'}
    {@const v = cellStr(fi, c)}
    {v === '' ? '—' : (c.options?.().find((o) => o.value === v)?.label ?? v)}
  {:else}
    {@const v = acc(c)(row)}
    {v == null || v === '' ? '—' : v}
  {/if}
{/snippet}

<!-- Header context menu: Sort/Wrap at top level; Filter▸ and Aggregate▸ are
     nested flyouts (owner: "aggregation as well as filtering ... could be
     added to a nested menu instead of showing them straight in the context
     menu"). Dismissal is the shared document-level pointerdown/Escape/
     contextmenu listener below — no fixed backdrop (see the col-wrap note). -->
{#if ctxMenu}
  {@const cc = byKey.get(ctxMenu.key)}
  <!-- `use:floatingLayer`: one floating layer at a time, so a hovered cell/header
       tooltip cannot stay up beside this menu — see
       `$lib/components/ui/floating-layer.svelte.ts`. -->
  <div
    class="ctx-menu"
    bind:this={ctxMenuRoot}
    use:floatingLayer
    style="left:{ctxMenu.x}px; top:{ctxMenu.y}px"
  >
    {#if cc}
      {@const fKind = filterKindOf(cc)}
      {#if cc.sortable !== false}
        <Button
          variant="ghost"
          size="xs"
          class="ctx-item"
          onclick={() => {
            setSort(cc, 'asc');
            closeCtx();
          }}><ArrowUp size={iconSizes.sm} /> {m.data_table_sort_asc()}</Button
        >
        <Button
          variant="ghost"
          size="xs"
          class="ctx-item"
          onclick={() => {
            setSort(cc, 'desc');
            closeCtx();
          }}><ArrowDown size={iconSizes.sm} /> {m.data_table_sort_desc()}</Button
        >
        <div class="ctx-sep"></div>
      {/if}
      <Button
        variant="ghost"
        size="xs"
        class="ctx-item"
        onclick={() => {
          toggleWrap(cc.key);
          closeCtx();
        }}
      >
        <WrapText size={iconSizes.sm} />
        {m.data_table_wrap_text()}
        {#if wrap.has(cc.key)}<Check size={iconSizes.xs} class="ctx-check" />{/if}
      </Button>
      {#if cc.hideable !== false}
        <!-- Reuses the same `hidden` state/`toggleHidden` setter as the ⚙ column-visibility
             menu — never a second visibility state. -->
        <Button
          variant="ghost"
          size="xs"
          class="ctx-item"
          onclick={() => {
            toggleHidden(cc.key);
            closeCtx();
          }}
        >
          <EyeOff size={iconSizes.sm} />
          {m.data_table_hide_column()}
        </Button>
      {/if}
      <div class="ctx-sep"></div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="ctx-parent" onmouseenter={() => (ctxSub = 'filter')}>
        <Button
          variant="ghost"
          size="xs"
          class="ctx-item"
          aria-haspopup="menu"
          aria-expanded={ctxSub === 'filter'}
          onclick={() => (ctxSub = ctxSub === 'filter' ? null : 'filter')}
          onkeydown={(e: KeyboardEvent) => {
            if (e.key === 'ArrowRight') ctxSub = 'filter';
            else if (e.key === 'ArrowLeft') ctxSub = null;
          }}
        >
          <ListFilter size={iconSizes.sm} />
          {m.data_table_ctx_filter()}
          <ChevronRight size={iconSizes.xs} class="ctx-chevron" />
        </Button>
        {#if ctxSub === 'filter'}
          <div class="ctx-sub-menu" class:flip={ctxMenu.flip}>
            <Button
              variant="ghost"
              size="xs"
              class="ctx-item"
              onclick={() => {
                pickFilter(cc.key);
                closeCtx();
              }}
            >
              {m.data_table_ctx_filter_open()}
            </Button>
            <div class="ctx-sep"></div>
            {#each opsFor(fKind) as op (op)}
              <Button
                variant="ghost"
                size="xs"
                class="ctx-item"
                onclick={() => {
                  pickFilterOp(cc.key, fKind, op);
                  closeCtx();
                }}
              >
                {opLabel(fKind, op)}
              </Button>
            {/each}
          </div>
        {/if}
      </div>
      {#if numericKeys.has(cc.key)}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="ctx-parent" onmouseenter={() => (ctxSub = 'aggregate')}>
          <Button
            variant="ghost"
            size="xs"
            class="ctx-item"
            aria-haspopup="menu"
            aria-expanded={ctxSub === 'aggregate'}
            onclick={() => (ctxSub = ctxSub === 'aggregate' ? null : 'aggregate')}
            onkeydown={(e: KeyboardEvent) => {
              if (e.key === 'ArrowRight') ctxSub = 'aggregate';
              else if (e.key === 'ArrowLeft') ctxSub = null;
            }}
          >
            <Sigma size={iconSizes.sm} />
            {m.data_table_ctx_aggregate()}
            <ChevronRight size={iconSizes.xs} class="ctx-chevron" />
          </Button>
          {#if ctxSub === 'aggregate'}
            <div class="ctx-sub-menu" class:flip={ctxMenu.flip}>
              <!-- non-exclusive: toggle each; menu stays open so several can be enabled -->
              {#each [['sum', m.data_table_agg_sum()], ['avg', m.data_table_agg_avg()], ['count', m.data_table_agg_count()]] as [mode, label] (mode)}
                <Button
                  variant="ghost"
                  size="xs"
                  class="ctx-item"
                  onclick={() => toggleAggregate(cc.key, mode as AggMode)}
                >
                  {@render aggIcon(mode as AggMode)}
                  {label}
                  {#if aggregates[cc.key]?.includes(mode as AggMode)}<Check
                      size={iconSizes.xs}
                      class="ctx-check"
                    />{/if}
                </Button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
      {#if customDefinition(cc.key) && customBundle?.canManage}
        <div class="ctx-sep"></div>
        <Button
          variant="ghost"
          size="xs"
          class="ctx-item"
          onclick={() => {
            void openCustomManager(customDefinition(cc.key)?.id ?? null);
            closeCtx();
          }}
        >
          <Settings2 size={iconSizes.xs} />
          {m.custom_columns_configure()}
        </Button>
      {/if}
    {/if}
  </div>
{/if}

{#if customEnabled && tableId && customBundle}
  {#key customScopeKey}
    <CustomPropertyManager
      bind:open={customManagerOpen}
      scopeKey={customScopeKey}
      tableId={tableId as CustomPropertyTableId}
      definitions={customManagerDefinitions}
      canManage={customBundle.canManage}
      loadFailed={customDefinitionsLoadFailed}
      selectedId={customManagerSelectedId}
      createOnOpen={customManagerCreate}
      actions={managerActions}
      onchanged={changeCustomDefinition}
      onloaded={(definitions) => {
        customManagerDefinitions = definitions;
        if (customBundle)
          customBundle = {
            ...customBundle,
            definitions: definitions.filter((entry) => !entry.archivedAt),
          };
      }}
      isScopeCurrent={(scope) => customScopeKey === scope}
      onreload={() => void openCustomManager(customManagerSelectedId, customManagerCreate)}
      previewRecords={customPreviewRecords}
    />
  {/key}
{/if}

{#if exportOn}
  <ExportDialog
    bind:open={exportOpen}
    columns={exportDialogCols}
    count={server?.total ?? view.length}
    formats={server?.exportFormats}
    onexport={handleExport}
  />
{/if}

{#if rowMenu}
  <ContextMenu
    x={rowMenu.x}
    y={rowMenu.y}
    items={actionsForRow(rowMenu.row)}
    label={m.shell_record_actions()}
    onclose={closeRowMenu}
    onselect={(item) => {
      if (!rowMenu) return;
      const action = findRecordAction(actionsForRow(rowMenu.row), item.id);
      if (!action || action.disabled) return;
      closeRowMenu();
      Promise.resolve()
        .then(() => action.run?.())
        .catch(() => toastError(m.common_error()));
    }}
  />
{/if}

<style>
  /* ── Compact toolbar ─────────────────────────────────────────────────── */
  /* Shape (flex row, gap, padding, border-bottom) comes from the shared
     `.view-toolbar` contract (app.css) applied alongside this class on the
     element; only the publicly-overridable `--dt-head-h` hook stays here. */
  .dt-toolbar {
    min-height: var(--dt-head-h);
  }
  .dt-count {
    font-size: var(--font-size-label);
    color: var(--color-muted-foreground);
    white-space: nowrap;
  }
  /* ── Toolbar icon-button contract (owner directive 2026-09-29: "squares vs
     squircles" — every toolbar icon trigger now shares ONE box) ─────────────
     `.dt-tool` and the `.dt-view-tools` pill frame are GLOBAL recipes in
     `app.css` (hoisted 2026-09-30, next to the Chip Contract) — `FilterAddMenu`
     renders a `.dt-tool` span outside any `DataTable` (the POS sell toolbar),
     so the recipe can't stay scoped to this file's `.dt-toolbar` ancestor. */
  .col-menu-div {
    height: 1px;
    margin: var(--space-1) var(--space-2);
    background: var(--color-border, var(--hairline));
  }
  /* ── Table options popover (⚙): kebab (org apply) + "Open in" + Properties ─ */
  /* Breathing room (owner 2026-09-30: "text too close to the edges"): the
     menu owns an inner gutter; headings and rows inset by the same step. */
  .dt-options-menu {
    display: flex;
    flex-direction: column;
    min-width: 15rem;
    max-width: 19rem;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-1) var(--space-2);
  }
  .dt-options-menu :global(.dt-opt-block) {
    padding: var(--space-1) var(--space-2) var(--space-2);
  }
  .dt-options-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .dt-options-head :global(.col-menu-h) {
    padding: 0;
  }
  .dt-options-menu :global(.col-open-in) {
    margin: 0 var(--space-2) var(--space-1);
  }
  /* The popover is a fixed width (15–19rem); SegmentedControl's buttons default
     to nowrap/content-sized, so the 3-option "open in" control (longest in es:
     "Página completa"/"Ventana modal"/"Panel lateral") overflowed past the
     popover's right edge (prod screenshot, ~390px). Shrink-to-fit here instead
     of widening the popover, which is governed centrally for every menu. */
  .dt-options-menu :global(.col-open-in .seg-btn) {
    flex: 1 1 0;
    min-width: 0;
    white-space: normal;
    text-align: center;
    line-height: 1.2;
  }
  .dt-options-menu :global(.dt-opt-row) {
    display: flex;
    width: 100%;
    height: auto;
    justify-content: flex-start;
    padding: var(--space-2) var(--space-2);
    border: none;
    background: transparent;
    border-radius: var(--radius-sm);
    font-size: var(--font-size-body);
    font-weight: 400;
    color: var(--color-foreground);
    text-align: left;
  }
  .dt-options-menu :global(.dt-opt-row > span) {
    width: 100%;
    justify-content: flex-start;
    gap: var(--space-2);
  }
  .dt-options-menu :global(.dt-opt-row:hover) {
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
  }
  /* ── Trailing add-column cell: NOT sticky, scrolls with the last data
       column, always the table's true last column (after dt-act). ────────── */
  th.dt-add-col {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  /* ── Floating bulk bar (Notion-style; replaces the old toolbar kebab) ───── */
  .dt-bulk-anchor {
    position: sticky;
    bottom: var(--space-4);
    left: 0;
    width: 100%;
    height: 0;
    overflow: visible;
    z-index: var(--layer-sticky);
    pointer-events: none;
  }
  .dt-bulk-bar {
    pointer-events: auto;
    position: absolute;
    bottom: 0;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-full);
    background: var(--color-overlay);
    box-shadow: var(--shadow-overlay);
    white-space: nowrap;
    animation: panel-fade-in var(--duration-fast) var(--ease-standard);
  }
  .dt-bulk-count {
    padding: 0 var(--space-2);
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .dt-bulk-div {
    width: 1px;
    align-self: stretch;
    margin: var(--space-1) 0;
    background: var(--color-border, var(--hairline));
  }
  .dt-bulk-trig {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding: 0 var(--space-2);
    height: var(--control-height-sm);
    font-size: var(--font-size-caption);
    font-weight: 500;
    color: var(--color-text-primary);
    border-radius: var(--radius-sm);
  }
  .dt-bulk-bar :global(.dt-bulk-item) {
    color: var(--color-text-primary);
  }
  .dt-bulk-bar :global(.dt-bulk-item.danger) {
    color: var(--color-danger-fg);
  }
  .dt-bulk-edit-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-2);
    min-width: 12rem;
  }
  .dt-bulk-note {
    color: var(--color-warning-fg);
    white-space: normal;
  }
  .dt-bulk-checklist {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    max-height: 12rem;
    overflow-y: auto;
  }
  :global(.dt-bulk-check-opt) {
    justify-content: flex-start;
  }

  /* ── Table + fixed layout (resize one col → others hold; scroll x) ─────── */
  .dt-table {
    --dt-shadow-before: inset 2px 0 0 0 var(--color-accent);
    --dt-shadow-after: inset -2px 0 0 0 var(--color-accent);
    table-layout: fixed;
    border-collapse: collapse;
  }
  /* vertical-align:bottom pins every header's title to the cell bottom, so
	   titles line up across columns no matter how many aggregates stack above. */
  .dt-th {
    position: relative;
    user-select: none;
    vertical-align: bottom;
  }
  .dt-table.dragging .dt-th {
    cursor: grabbing;
  }
  .dt-th.dragging {
    z-index: var(--layer-dropdown);
    background: var(--color-card);
    box-shadow: var(--shadow-elevation-3);
    opacity: 0.97;
    cursor: grabbing;
  }
  .dt-th.drop-before {
    box-shadow: var(--dt-shadow-before);
  }
  .dt-th.drop-after {
    box-shadow: var(--dt-shadow-after);
  }
  .dt-hlabel {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Aggregates always stack vertically, above the title, right-aligned so the
	   value column lines up and the trailing icon sits under the sort/filter arrow. */
  .dt-agg-row {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: var(--space-0-5);
    margin-bottom: var(--space-1);
  }
  /* Desaturated vs the pure accent a sorted header uses, so aggregate figures
	   read as secondary and don't get confused with the active-sort colour.
	   Override --dt-agg-color to retune. */
  .dt-agg {
    display: inline-flex;
    align-items: center;
    gap: var(--space-0-5);
    font-size: var(--font-size-telemetry);
    font-weight: 600;
    color: var(
      --dt-agg-color,
      color-mix(in srgb, var(--color-accent) 45%, var(--color-muted-foreground))
    );
    font-variant-numeric: tabular-nums;
  }
  .dt-table :global(.sort-h) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    min-width: 0;
    height: auto;
    padding: 0;
    border: none;
    background: transparent;
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  .dt-table :global(.sort-h:hover) {
    background: transparent;
    color: var(--color-foreground);
  }
  .dt-table :global(.sort-h.active) {
    color: var(--color-link);
  }
  :global(.sort-h .dim) {
    opacity: 0.35;
    flex-shrink: 0;
  }
  /* Drag grip pinned to the far LEFT edge of every header, regardless of the
	   column's text alignment. Decorative — pointer-events off so the drag
	   (th pointerdown) and the sort/filter controls beneath it still work. */
  :global(.dt-th .grip) {
    position: absolute;
    left: 3px;
    bottom: 0.6rem;
    opacity: 0;
    cursor: grab;
    color: var(--color-muted-foreground);
    transition: opacity var(--duration-fast) var(--ease-standard);
    pointer-events: none;
  }
  .dt-th:hover :global(.grip) {
    opacity: 0.45;
  }
  .dt-resize {
    position: absolute;
    top: 0;
    right: -2px;
    width: 7px;
    height: 100%;
    cursor: col-resize;
    z-index: var(--layer-sticky);
    touch-action: none;
  }
  .dt-resize::after {
    content: '';
    position: absolute;
    top: 25%;
    right: 3px;
    width: 1px;
    height: 50%;
    background: var(--hairline);
    transition: background-color var(--duration-fast) var(--ease-standard);
  }
  .dt-resize:hover::after,
  .dt-resize.resizing::after {
    background: var(--color-accent);
  }

  /* Cells: clip by default (fixed widths); wrap opt-in via context menu. */
  .dt-cell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dt-cell.dt-wrap {
    white-space: normal;
    word-break: break-word;
    text-overflow: clip;
    overflow: visible;
  }
  /* Wrap must also defeat cell content that hard-codes truncation (e.g. a custom
	   cell's Tailwind `truncate` = nowrap+ellipsis). Two classes beat that utility
	   without !important. */
  .dt-cell.dt-wrap :global(*) {
    white-space: normal;
    text-overflow: clip;
    overflow: visible;
    max-width: none;
  }
  .dt-row.child {
    background: color-mix(in srgb, var(--color-foreground) 3%, transparent);
  }
  /* Roving keyboard focus (j/k, arrows) — subtle, distinct from hover. */
  .dt-row.focused {
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
    box-shadow: var(--dt-shadow-before);
  }
  .dt-tree-cell {
    padding-left: calc(var(--space-2) + var(--tree-depth) * var(--space-4));
  }
  /* Table wrapper is the grid-key scope (tabindex=0); suppress the mouse-click
	   focus ring but keep it for keyboard focus. */
  .dt-scroll {
    outline: none;
  }
  .dt-scroll:focus-visible {
    outline: 2px solid var(--color-focus-ring);
    outline-offset: -2px;
  }
  /* A cell-range drag must not also select surrounding text/UI. */
  .dt-scroll.dt-dragging {
    user-select: none;
  }

  /* Expand toggle + custom block row */
  .dt-table :global(.dt-exp) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.25rem;
    height: 1.25rem;
    padding: 0;
    border: none;
    background: transparent;
    border-radius: var(--radius-sm);
    color: var(--color-muted-foreground);
    cursor: pointer;
    transition:
      transform var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard);
  }
  .dt-table :global(.dt-exp:hover) {
    color: var(--color-foreground);
    background: transparent;
  }
  .dt-table :global(.dt-exp.open) {
    transform: rotate(90deg);
    color: var(--color-link);
  }
  .dt-block-row > .dt-block {
    padding: 0;
    background: color-mix(in srgb, var(--color-foreground) 3%, transparent);
    border-bottom: 1px solid var(--hairline);
  }

  /* ── Themed checkboxes ───────────────────────────────────────────────────
	   Fixed 1rem box in BOTH states (border inside via border-box + padding 0,
	   so the check icon never changes the control's size). Unchecked must read
	   on the row background: strong border on a raised surface. ────────────── */
  .dt-table :global(.dt-check) {
    display: inline-grid;
    place-items: center;
    /* Never baseline-aligned (owner 2026-09-30): an EMPTY inline-grid sits on
       the line box's baseline and gains a descent, so the unchecked box rode
       4 px low and the row's line box grew; checking it (a glyph appears)
       moved the baseline back — the box jumped and every row "shrank". */
    vertical-align: middle;
    box-sizing: border-box;
    width: 1rem;
    height: 1rem;
    padding: 0;
    border-radius: var(--radius-sm);
    border: 1px solid var(--color-border-strong);
    background: var(--color-surface-2);
    color: transparent;
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard);
  }
  .dt-table :global(.dt-check:hover) {
    border-color: var(--color-accent);
    background: var(--color-surface-3);
  }
  /* Row hover promotes the (unchecked) checkbox so the click target is obvious. */
  .dt-row:hover :global(.dt-check:not(.on):not(.ind)) {
    border-color: var(--color-accent);
    background: var(--color-surface-3);
  }
  .dt-table :global(.dt-check.on),
  .dt-table :global(.dt-check.ind) {
    background: var(--color-accent);
    border-color: var(--color-accent);
    color: var(--color-on-accent);
  }

  .dt-cell :global(.dt-inp),
  .dt-bulk-edit-panel :global(.dt-inp) {
    height: var(--control-height-sm);
    padding: 0 var(--space-2);
    font-size: var(--font-size-body);
    border-radius: var(--radius-sm);
    background: var(--color-bg3);
    border: 1px solid var(--hairline);
    color: var(--color-foreground);
  }
  .dt-cell :global(.dt-cell-input),
  .dt-cell :global(.dt-cell-input [data-part='input-wrap']) {
    display: contents;
  }
  /* ── ID + Title columns (table registry) ───────────────────────────── */
  .dt-cell.dt-id {
    font-family: var(--font-mono);
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
    white-space: nowrap;
  }
  /* Owner directive 2026-09-29: `.dt-open` is the ONLY way into a record now
     (a plain row click no longer navigates — see `resolveRowOpen` — because
     it used to fire out from under a tags/category picker the row click also
     opened). It is right-aligned and, when the column is too narrow for the
     title text, OVERLAYS the text rather than wrapping/pushing — always an
     OPAQUE surface behind it, never see-through. */
  .dt-title {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--space-1);
    max-width: 100%;
  }
  /* A custom title cell (consumer `cell`/`cells` snippet, e.g. catalog's name
     column) renders as a plain child here, without `.dt-title-link`'s flex/
     overflow rules — an author max-width (Tailwind arbitrary `max-w-[16rem]`
     etc.) then keeps clipping the text after the column is dragged wider,
     because it never tracked the <col> width to begin with. Force it to fill
     + ellipsize like the link does (two classes beat the utility, same trick
     as dt-wrap below — skip it in wrap mode, which wants the opposite). */
  .dt-cell:not(.dt-wrap) .dt-title > :global(*:not(.dt-open)) {
    flex: 1;
    min-width: 0;
    max-width: none;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dt-title > :global(.dt-title-link) {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-link);
  }
  .dt-title > :global(.dt-title-link:hover) {
    text-decoration: underline;
  }
  /* Notion: the open affordance appears on row hover / keyboard focus. */
  .dt-title > :global(.dt-open) {
    position: absolute;
    right: var(--space-1);
    top: 50%;
    translate: 0 -50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.25rem;
    height: 1.25rem;
    flex-shrink: 0;
    border-radius: var(--radius-xs);
    color: var(--color-link);
    background: var(--color-surface-1);
    opacity: 0;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  /* Opaque backing matches whatever the ROW currently paints underneath it
     (default row bg vs. the `.dt-row:hover` bg) so the square never reads as
     a translucent cutout over the title text it overlays. */
  .dt-row:hover :global(.dt-open) {
    background: var(--color-bg3);
  }
  .dt-row:hover :global(.dt-open),
  .dt-title > :global(.dt-open:focus-visible),
  .dt-cell.dt-sel-focus :global(.dt-open) {
    opacity: 1;
  }
  .dt-title > :global(.dt-open svg) {
    width: 0.75rem;
    height: 0.75rem;
  }
  .dt-title > :global(.dt-open:hover) {
    background: color-mix(in srgb, var(--color-accent) 12%, var(--color-bg3));
  }
  /* ── Cell editing ───────────────────────────────────────────────────── */
  .dt-cell.dt-editable {
    position: relative;
    cursor: cell;
    user-select: none;
  }
  .dt-cell.dt-sel {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
  .dt-cell.dt-sel-focus {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .dt-scroll :global([data-kactive]) {
    outline: 2px solid var(--color-focus-ring);
    outline-offset: -2px;
  }
  .dt-cell.dt-fillprev {
    outline: 1px solid var(--color-accent);
    outline-offset: -1px;
    background: color-mix(in srgb, var(--color-accent) 5%, transparent);
  }
  /* Copied-range "marching ants" — per-side borders draw only the OUTER
     boundary of the copied box/rows, not every interior cell edge. */
  .dt-cell.dt-copy-t {
    border-top: 2px dotted var(--color-accent);
  }
  .dt-cell.dt-copy-r {
    border-right: 2px dotted var(--color-accent);
  }
  .dt-cell.dt-copy-b {
    border-bottom: 2px dotted var(--color-accent);
  }
  .dt-cell.dt-copy-l {
    border-left: 2px dotted var(--color-accent);
  }
  .dt-cell.dt-pending {
    color: var(--color-text-tertiary);
  }
  .dt-cell.dt-failed {
    outline: 2px solid var(--color-danger-border);
    outline-offset: -2px;
    background: var(--color-danger-surface);
  }
  .dt-cell.dt-editing {
    padding: 0 var(--space-1);
    overflow: visible;
  }
  /* The cell's own selection outline is the editor's single border (Notion):
     the input drops its chrome so the two don't stack into a double frame. */
  .dt-cell.dt-editing :global(.dt-inp) {
    width: 100%;
    min-width: 0;
    border-color: transparent;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    outline: none;
  }
  .dt-fill {
    position: absolute;
    right: -1px;
    bottom: -1px;
    width: 0.5rem;
    height: 0.5rem;
    background: var(--color-accent);
    border: 1px solid var(--color-on-accent);
    cursor: crosshair;
    z-index: var(--layer-base);
  }
  .dt-bool {
    display: inline-flex;
    width: 1rem;
    height: 1rem;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-xs);
    border: 1px solid var(--color-border-strong);
    background: var(--color-surface-2);
    color: var(--color-on-accent);
    vertical-align: middle;
  }
  .dt-bool.on {
    background: var(--color-accent);
    border-color: var(--color-accent);
  }

  /* ── Column menu ─────────────────────────────────────────────────────── */
  /* Dismissal is a document-level outside-pointerdown + Escape listener (see
     the single `<svelte:document>` near the template root) — governance
     forbids a `position: fixed` backdrop element (an ancestor with
     `backdrop-filter`/`transform`, e.g. the sticky blurred `<thead>`, becomes
     its containing block and silently shrinks the "viewport" backdrop, which
     is also what left the pointer cursor stuck in "pointer" mode everywhere
     while a menu was open). */
  .col-wrap {
    position: relative;
    display: inline-flex;
  }
  .col-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: var(--layer-popover);
    min-width: 13rem;
    max-height: 22rem;
    overflow: auto;
    background: var(--color-card);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
    padding: var(--space-1);
  }
  .col-menu-h {
    font-size: var(--font-size-telemetry);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--color-muted-foreground);
    padding: var(--space-1) var(--space-2);
  }
  .col-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    border-radius: var(--radius-sm);
  }
  .col-item:hover {
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
  }
  .col-item.dragging {
    opacity: 0.5;
  }
  :global(.col-item .col-grip) {
    color: var(--color-muted-foreground);
    cursor: grab;
    opacity: 0.5;
    flex-shrink: 0;
    margin-left: var(--space-0-5);
  }
  .col-menu :global(.col-check-btn) {
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;
    height: auto;
    justify-content: flex-start;
    padding: var(--space-2) var(--space-1);
    border: none;
    background: transparent;
    text-align: left;
    cursor: pointer;
  }
  .col-menu :global(.col-check-btn > span) {
    width: 100%;
    justify-content: flex-start;
    gap: var(--space-2);
  }
  .col-menu :global(.col-check-btn:hover) {
    background: transparent;
  }
  .col-menu :global(.col-check-btn:disabled) {
    cursor: default;
  }
  .col-check {
    display: grid;
    place-items: center;
    width: 1rem;
    height: 1rem;
    border-radius: var(--radius-sm);
    border: 1px solid var(--hairline);
    flex-shrink: 0;
    color: var(--color-accent-foreground, var(--color-bg));
  }
  .col-check.on {
    background: var(--color-accent);
    border-color: var(--color-accent);
  }
  .col-label {
    font-size: var(--font-size-body);
  }

  /* ── Header context menu ─────────────────────────────────────────────── */
  .ctx-menu {
    position: fixed;
    z-index: var(--layer-popover);
    min-width: 12rem;
    background: var(--color-card);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
    padding: var(--space-1);
  }
  .ctx-menu :global(.ctx-item) {
    display: flex;
    align-items: center;
    width: 100%;
    height: auto;
    justify-content: flex-start;
    text-align: left;
    padding: var(--space-2);
    border: none;
    background: transparent;
    font-size: var(--font-size-body);
    font-weight: 400;
    border-radius: var(--radius-sm);
    color: var(--color-foreground);
    cursor: pointer;
  }
  .ctx-menu :global(.ctx-item > span) {
    width: 100%;
    justify-content: flex-start;
    gap: var(--space-2);
  }
  .ctx-menu :global(.ctx-item:hover) {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
  :global(.ctx-item .ctx-check) {
    margin-left: auto;
    color: var(--color-link);
  }
  :global(.ctx-item .ctx-chevron) {
    margin-left: auto;
    color: var(--color-muted-foreground);
  }
  /* ── Filter▸ / Aggregate▸ nested flyouts (owner: group these into a nested
       menu) — hover- or click-opened, ArrowRight/ArrowLeft to open/close;
       flips to the LEFT of the parent row near the viewport's right edge
       (`ctxMenu.flip`, computed once at open time in `openCtx`). ─────────── */
  .ctx-parent {
    position: relative;
  }
  .ctx-sub-menu {
    position: absolute;
    top: 0;
    left: 100%;
    margin-left: var(--space-1);
    min-width: 12rem;
    background: var(--color-card);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
    padding: var(--space-1);
    z-index: var(--layer-popover);
  }
  .ctx-sub-menu.flip {
    left: auto;
    right: 100%;
    margin-left: 0;
    margin-right: var(--space-1);
  }
  .ctx-sep {
    height: 1px;
    background: var(--hairline);
    margin: var(--space-1) 0;
  }
  /* ── Public geometry hooks ────────────────────────────────────────────────
     `--dt-row-h`     row height estimate (set inline from `density`)
     `--dt-head-h`    toolbar/header strip height (default 2.25rem)
     `--dt-sticky-bg` opaque paint behind a frozen column — a transparent sticky
                      cell lets the scrolling columns read straight through it.
     Every one is overridable from a caller's `style`/scoped CSS. ───────────── */
  .dt-root {
    --dt-row-h: 44px;
    --dt-head-h: var(--control-height-lg);
    --dt-sticky-bg: var(--color-surface-1);
  }
  /* Density presets: the row estimate above plus the cell padding that actually
     produces it. `normal` adds no class at all, so it stays byte-identical. */
  .dt-compact :global(.dt-cell),
  .dt-compact :global(.dt-th) {
    padding-top: var(--space-1);
    padding-bottom: var(--space-1);
  }
  .dt-comfortable :global(.dt-cell) {
    padding-top: var(--space-3);
    padding-bottom: var(--space-3);
  }

  /* ── Loading skeleton ─────────────────────────────────────────────────── */
  .dt-skeleton {
    display: flex;
    flex-direction: column;
  }
  .dt-skeleton-row {
    padding: var(--space-1) var(--space-3);
    border-bottom: 1px solid var(--hairline);
  }

  /* ── Filter chip bar ──────────────────────────────────────────────────── */
  /* `.dt-chips` / `.dt-adv-chip` / `.dt-adv-trigger` / `.dt-chip-clear` are
     GLOBAL recipes in `app.css` (hoisted 2026-09-30, same reason as `.dt-tool`
     above — the POS sell toolbar hosts an identical chip bar outside any
     `DataTable`). */

  /* ── Group header rows ────────────────────────────────────────────────── */
  .dt-group-row > .dt-group-cell {
    padding: var(--space-1) var(--space-2);
    background: color-mix(in srgb, var(--color-foreground) 4%, transparent);
    border-bottom: 1px solid var(--hairline);
    white-space: nowrap;
  }
  .dt-group-label {
    font-weight: 600;
    color: var(--color-foreground);
  }
  .dt-group-count {
    margin-left: var(--space-2);
    font-size: var(--font-size-label);
    color: var(--color-muted-foreground);
  }
  .dt-sort-rank {
    font-size: var(--font-size-telemetry);
    color: var(--color-link);
  }

  /* ── Frozen columns + sticky actions column ───────────────────────────────
     A frozen cell has to outrank its scrolling siblings (some of which are
     `position: relative` for the editing affordances) but must NOT outrank the
     app chrome. `isolation: isolate` on the row makes the contest LOCAL, which
     is the layer contract: order tiers inside a container, never climb the
     global ladder. */
  .dt-has-sticky :global(tr) {
    isolation: isolate;
  }
  .dt-cell.dt-frozen,
  .dt-th.dt-frozen,
  .dt-foot-cell.dt-frozen,
  td.dt-act,
  th.dt-act {
    position: sticky;
    z-index: var(--layer-sticky);
    background: var(--dt-sticky-bg);
  }
  td.dt-act,
  th.dt-act {
    right: 0;
    padding: 0 var(--space-2);
    overflow: visible;
  }
  /* The separator only appears once the pane has actually scrolled sideways, so
     a table that fits shows no stray divider line. */
  .dt-scroll.scrolled-x :global(.dt-frozen-last) {
    border-right: 1px solid var(--hairline);
  }
  .dt-scroll.scrolled-x :global(.dt-act) {
    border-left: 1px solid var(--hairline);
  }
  .dt-row:hover .dt-frozen,
  .dt-row:hover .dt-act {
    background: var(--color-bg3);
  }
  .dt-row-actions {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-1);
    width: 100%;
    white-space: nowrap;
  }
  /* Hover mode: revealed by row hover, keyboard focus inside the row, or the
     roving row focus — never hidden from a keyboard user. */
  .dt-root:not(.dt-actions-always) .dt-row-actions {
    opacity: 0;
    /* An invisible rail must not eat clicks on the cells under it. */
    pointer-events: none;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  .dt-root:not(.dt-actions-always) .dt-row:hover .dt-row-actions,
  .dt-root:not(.dt-actions-always) .dt-row:focus-within .dt-row-actions,
  .dt-root:not(.dt-actions-always) .dt-row.focused .dt-row-actions {
    opacity: 1;
    pointer-events: auto;
  }

  /* ── Footer row ───────────────────────────────────────────────────────── */
  .dt-tfoot {
    position: sticky;
    bottom: 0;
    background: var(--color-surface-1);
    z-index: var(--layer-sticky);
  }
  .dt-foot-cell {
    border-top: 1px solid var(--hairline);
    font-size: var(--font-size-label);
    color: var(--color-foreground);
    white-space: nowrap;
  }
  .dt-foot-val {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-variant-numeric: tabular-nums;
  }
</style>
