<script lang="ts" module>
  /** Grid window — the DEFAULTS for the `startHour`/`endHour`/`pxPerHour`/
   *  `snapMin` props, so a caller that states nothing renders the grid every
   *  surface has rendered since this component existed. */
  export const DEFAULT_START_HOUR = 7;
  export const DEFAULT_END_HOUR = 21;
  export const DEFAULT_PX_PER_HOUR = 56;
  /** Time-axis scale bounds (gutter drag / `onpxperhour`) — exported so the
   *  page can clamp the persisted preference to the same range. */
  export const PX_PER_HOUR_MIN = 24;
  export const PX_PER_HOUR_MAX = 240;
  /** Empty-slot clicks snap to quarter hours. */
  export const DEFAULT_SNAP_MIN = 15;

  // ── Infinite week scrolling (owner ask 2026-09-25) ────────────────────────
  // Week view renders onto a FIXED runway of day columns the scroller slides
  // over, so "next week" is a native horizontal scroll (day snapping, no
  // navigation, no load). 105 weeks is ±1 year of runway around wherever the
  // calendar opened — past that the date picker re-anchors it (`goToDay`).
  const RUNWAY_DAYS = 105 * 7;
  const RUNWAY_BEHIND = 52 * 7;
  /** `weekDays` stepper bounds (kebab "Days per screen") — exported so the
   *  page can clamp the persisted preference to the same range. */
  export const WEEK_DAYS_MIN = 2;
  export const WEEK_DAYS_MAX = 14;
  /** Columns kept in the DOM past each visible edge. */
  /** Columns rendered beyond the visible ones on each side. THREE weeks, not
   *  one: the rendered window only moves when a scroll SETTLES (see `renderX`),
   *  so a prev/next step, a handful of wheel notches or a short fling must stay
   *  inside it — otherwise the tail of the gesture scrolls over empty runway. */
  const RENDER_PAD = 21;
  /** Time-gutter width — default for the `gutterPx` prop, which publishes it as
   *  `--cal-gutter` on the root so JS and CSS can never disagree. */
  export const DEFAULT_GUTTER_PX = 52;

  // ── Infinite month scrolling (owner ask 2026-09-25) ───────────────────────
  // "Available views are day/week/month (month has up/down infinite scroll)."
  // Month view is the week runway turned 90°: rows of ISO weeks (Monday first)
  // on a FIXED vertical runway of 105 rows anchored 52 weeks behind the date the
  // calendar opened on, y-snapped per row, with only the rows near the viewport
  // in the DOM. Every rule the week runway earned the hard way applies — the
  // render window moves only when a scroll SETTLES, the label follows a
  // per-frame scroll position, and a width/height change re-anchors by INDEX.
  const RUNWAY_ROWS = 105;
  const MONTH_BEHIND = 52;
  /** Rows rendered beyond the visible ones on each side. SIX, not one screenful:
   *  the rendered window only moves on settle and one prev/next step is a whole
   *  MONTH (4–6 rows), so a smaller pad would let the tail of that step scroll
   *  over empty runway. */
  const MONTH_PAD = 6;
  /** Sticky header height — default for the `headHeightPx` prop, published as
   *  `--cal-head-h` on the root. */
  export const DEFAULT_HEAD_HEIGHT_PX = 40;
  /** Month-row height, in rem — default for the `monthRowRem` prop, published as
   *  `--cal-month-row`. */
  export const DEFAULT_MONTH_ROW_REM = 7.5;
  /** Month-row height while `compact`: a cell is only the day number and a
   *  count. Feeds the same `--cal-month-row`. */
  // 5.5rem ≈ 7 rows on a phone: about one month on screen, so the label and the dimming name the
  // right month and the visible weeks stay inside what the page already loaded (3.5rem showed ~12).
  const COMPACT_MONTH_ROW_REM = 5.5;
  /** Event chips a month cell shows before it collapses the rest into "+N more". */
  const MONTH_CHIPS = 3;
  /** A month cell has no y axis to read a time off, so its empty-space click
   *  opens the form at the start of the working day rather than at `startHour`
   *  (07:00 is when the grid starts, not when the front desk books). */
  const MONTH_NEW_TIME = '09:00';
  /** `scrollend` is Baseline-newish; older engines get a debounced `scroll`. */
  const HAS_SCROLLEND = typeof window !== 'undefined' && 'onscrollend' in window;
  /** dataTransfer type an external draggable must carry to be droppable here. */
  export const CALENDAR_DROP_MIME = 'application/x-minion-calendar-drop';
  /** Where the week runway had settled (HC-016): the FIRST visible day (not its
   *  Monday) and the time-axis offset — what a page keeps across a
   *  Calendar → Table/Board → Calendar switch so the remount lands exactly
   *  where the operator left, with no extra fetch. */
  export interface CalendarAnchor {
    firstDay: string;
    scrollTop: number;
  }

  /** A semantic status tone, or `null` for the calm terminal steps (neutral). */
  export type CalendarTone = 'success' | 'error' | 'warning' | 'info' | null;

  /** ONE fixed status ramp — the same hue on the chip, the box and the card.
   *  Default for the `statusTones` prop; a surface with its own status
   *  vocabulary passes its own map. */
  export const DEFAULT_STATUS_TONES: Record<string, CalendarTone> = {
    accepted: 'info',
    pending: 'warning',
    to_close: 'warning',
    completed: 'success',
    rejected: 'error',
    no_show: 'error',
    cancelled: null, // calm terminal step → neutral Badge
  };

  /** The same ramp for the SLIVER (the box's left border): `status` is the one
   *  colour source with no persisted colour of its own, so it paints the status
   *  token — never `--color-accent`, which is an action colour. Default for the
   *  `toneBorders` prop. */
  export const DEFAULT_TONE_BORDERS: Record<string, string> = {
    info: 'var(--color-info-border)',
    warning: 'var(--color-warning-border)',
    success: 'var(--color-success-border)',
    error: 'var(--color-danger-border)',
  };
</script>

<script lang="ts">
  import ClosureConfirmationDialog from './kit/ClosureConfirmationDialog.svelte';

  let closureDialog: ClosureConfirmationDialog;

  /**
   * The hub's ONE calendar grid: time axis, event boxes, hover card, view
   * switching and date navigation live here exactly once (it replaced a 732-line
   * POS fork flagged by the module-boundary audit). Every surface-specific
   * behaviour is reachable through a prop, a snippet or a callback — nothing
   * about a particular route lives inside this file.
   *
   * ## Configuring it
   * - `features` — behaviour switches (`./calendar-features.ts` holds the
   *   defaults table). `merge:false` makes drops plain moves, `kebab:false`
   *   drops the options menu, `agenda:true` adds the list view.
   * - Grid geometry — `startHour`, `endHour`, `pxPerHour`, `snapMin`,
   *   `monthRowRem`, `headHeightPx`, `gutterPx`. They drive BOTH the px
   *   arithmetic and the CSS vars below, so the two can never disagree.
   *   `pxPerHour` is also live: dragging the time gutter rescales it and
   *   `onpxperhour` reports the result for the page to persist.
   * - Vocabulary — `statusTones`, `toneBorders`, `colorSources`,
   *   `hoverFieldCatalog`, `blockFieldCatalog`.
   * - Snippets — `block`, `hoverCard`, `visitCard`, `toolbarStart`, `tools`,
   *   `kebabItems`, `chips`, `actions`, `empty`.
   * - The root element takes `class`, `style` and any other attribute
   *   (`...rest`), so a caller can override the public custom properties:
   *
   *   | Property | Default | What it sizes |
   *   |---|---|---|
   *   | `--cal-gutter` | `52px` (`gutterPx`) | sticky time-gutter width |
   *   | `--cal-head-h` | `40px` (`headHeightPx`) | sticky column-head band |
   *   | `--cal-month-row` | `7.5rem` (`monthRowRem`) | month-view row height |
   *   | `--cal-tier-col-head/-axis/-corner` | `1..3` | local stacking tiers |
   *
   *   Overriding a geometry var from CSS alone desynchronises it from the JS
   *   arithmetic — pass the matching prop instead, which sets both.
   *
   * `/pos/appointments` and `/scheduling/calendar` both render this component
   * (spec S1–S3, meta-repo
   * `specs/2026-09-27-hub-calendar-standardization-spec.md`). The Team time-off
   * calendar is the last one that does not — it needs a generic `CalendarItem`
   * shape this component has no room for yet; ledger §37 in
   * `proposals/2026-09-25-hub-pos-calendar-color-followups.md`.
   */
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { longpress, type LongpressDetail } from '$lib/actions/longpress';
  import {
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    Minus,
    MoreVertical,
    Plus,
    Receipt,
    ShoppingBag,
    SquareArrowOutUpRight,
    Palette,
    PaintBucket,
    Brush,
    LayoutTemplate,
    LayoutList,
    ArrowUpDown,
  } from 'lucide-svelte';
  import {
    Badge,
    Button,
    EmptyState,
    Popover,
    SegmentedControl,
    Spinner,
    Toggle,
    Tooltip,
    iconSizes,
  } from '$lib/components/ui';
  import { ConfirmDialog, Dialog, Sheet } from '$lib/components/ui/foundations';
  import { createOptimistic } from '$lib/utils/optimistic';
  import * as m from '$lib/paraglide/messages';
  import { announce } from '$lib/a11y/announce';
  import { blockDetail, statusIcon } from './block-label';
  import { calendarBoxStatus, calendarPresentationStatus, TO_CLOSE } from './booking-lifecycle';
  import { bookingStatusLabel } from './booking-status';
  import { formatDate, formatMoney, formatTime, weekdayLabels } from '$lib/utils/format';
  import { dateKeyWeekday, instantDateKey, instantParts } from '$lib/time/zoned';
  import {
    calendarDays,
    monthGridDays,
    productsForVisit,
    shiftCalendarDate,
    shiftCalendarMonth,
    todayIn,
    type CalendarBooking,
    type CalendarBookingTag,
    type CalendarClosure,
    type CalendarInvoice,
    type CalendarResource,
    type CalendarView,
    type SoldProduct,
  } from './calendar-window';
  import {
    dayAt,
    dayIndex,
    majorityMonth,
    mondayOf,
    renderedRange,
    rowAt,
    rowIndex,
  } from './runway';
  import {
    canMergeBookings,
    groupBookings,
    inactiveMemberCount,
    isInactiveMemberStatus,
    type BookingBox,
  } from './booking-groups';
  import { mergeTargetBox } from './merge-target';
  import { packLanes } from './lanes';
  import { mergeLanes } from './lane-session';
  import { clipToTrack } from './track-clip';
  import { minPxPerHour } from './time-scale';
  import { observeTruncation } from '$lib/components/ui/truncation';
  import { conflictLine, type MoveConflict, type MoveOpts, type MoveResult } from './move-conflict';
  import {
    bookingColor,
    bookingFacets,
    COLOR_SOURCES,
    SUBCOLUMN_SOURCES,
    DEFAULT_BLOCK_SOURCE,
    DEFAULT_SLIVER_SOURCE,
    type BookingColorKind,
    type ColorSource,
  } from './booking-color';
  import ColorSourcePicker, { type ColorSourceOption } from './ColorSourcePicker.svelte';
  import type { ContextMenuItem } from '$lib/components/ui/ContextMenu.svelte';
  import CalendarWindowIssues from './CalendarWindowIssues.svelte';
  import type { CalendarWindowState } from './kit/window-cache.svelte';
  import CustomPropertyManager from '$lib/components/data-table/custom-properties/CustomPropertyManager.svelte';
  import {
    BOOKINGS_TABLE,
    PROP_PREFIX,
    createBookingCustomValues,
    type BookingCustomValues,
  } from './kit/booking-custom-values.svelte';
  import { previewValues } from './color-source-preview';
  import {
    BLOCK_FIELDS,
    BLOCK_FIELDS_KEY,
    HOVER_FIELDS,
    HOVER_FIELDS_KEY,
    HOVER_SUB_FIELDS,
    hoverChildren,
    mergeFields,
    moveField,
    visibleFields,
    type BlockField,
    type HoverField,
    type HoverSubField,
  } from './hover-fields';
  import FieldsList from './FieldsList.svelte';
  import WeekStrip from './WeekStrip.svelte';
  import { nowLineTop, snapTrackMinutes } from './now-line';
  import { resolveFeatures, type CalendarFeatures } from './calendar-features';
  import { resolveCalendarMutation } from './calendar-time';
  import TagDot from '$lib/components/tags/TagDot.svelte';
  import TagChip from '$lib/components/tags/TagChip.svelte';

  interface Props {
    view: CalendarView;
    /** Focused calendar date, `YYYY-MM-DD`. */
    date: string;
    /** IANA timezone whose wall calendar this grid represents. */
    timeZone: string;
    /** Active organization + action boundary. In-flight gestures cannot cross it. */
    mutationScope: string;
    bookings: CalendarBooking[];
    resources: CalendarResource[];
    eventTypes: Array<{ id: string; title: string; color?: string | null; kindId?: string | null }>;
    /** Org event kinds with their colours — the `kind` colour source. */
    kinds?: BookingColorKind[];
    /** Org event tags (the same list the toolbar tag filter gets) and product
     *  categories — value lists the colour picker previews. Colouring itself
     *  reads each booking's own tags/`categoryColor`, so both are optional.
     *  TODO(handoff): `tagOptions` is the FILTER's list — the event-scope registry
     *  PLUS every tag found on a shown booking — so the tags preview grows/shrinks
     *  with the calendar window, while `categories` is org-wide. Harmless (both are
     *  previews) but inconsistent; the fix is an org-wide `listTags(ctx,'event')`-only
     *  prop for the preview, separate from the filter's union. */
    tagOptions?: Array<{ id?: string; name: string; color?: string | null }>;
    categories?: Array<{ name: string; color?: string | null }>;
    /** Which select-type column paints the box background / its left sliver.
     *  Omit `oncolorby` to hide the picker and keep the shipped defaults. */
    blockColorBy?: ColorSource;
    sliverColorBy?: ColorSource;
    oncolorby?: (next: { block: ColorSource; sliver: ColorSource }) => void;
    /** Both reflect into the URL so refresh and Back behave. `date` is only
     *  passed when the view change is also a jump — the month grid's "+N more"
     *  and day-number affordances open the DAY view ON that cell's date, which
     *  is one navigation, not a view change followed by a date change. */
    onview: (view: CalendarView, date?: string) => void;
    /**
     * The focused date moved. `silent` means the operator SCROLLED there on the
     * runway (week view): the URL must follow with a shallow `replaceState`,
     * never a `goto` — re-running the load on every settled scroll is the
     * latency the infinite scroller exists to remove.
     */
    ondate: (date: string, opts?: { silent?: boolean }) => void;
    /**
     * The visible day range, on init and after every settled scroll — the hook
     * the page's week cache loads/evicts data through. Day view never emits it.
     */
    onrange?: (first: string, last: string) => void;
    /** The runway position to open on, consulted ONCE at mount (HC-016): the
     *  week runway anchors on `anchor.firstDay` when it lies on the runway
     *  (else on `mondayOf(date)`) and the time axis opens at
     *  `anchor.scrollTop` instead of the top. Day and month views ignore it. */
    anchor?: CalendarAnchor;
    /** The runway settled or the grid is going away: the position a page should
     *  hand back as `anchor` on the next mount. */
    onanchor?: (anchor: CalendarAnchor) => void;
    /** A week fetch is in flight → the range label shows it (never a blocking
     *  overlay: what IS loaded stays on screen and interactive). */
    busy?: boolean;
    /** Visible week read states. Failed weeks stay explicit until exact retry. */
    windows?: CalendarWindowState[];
    onwindowretry?: (key: string) => void;
    /** Columns visible per screen in week view (2..14, default 7) — a
     *  per-viewer preference set from the kebab's "Days per screen" stepper.
     *  Day/month views ignore it. */
    weekDays?: number;
    onweekdays?: (n: number) => void;
    /** Clicking an existing event. */
    onopen: (bookingId: string, opts?: { reschedule?: boolean }) => void;
    /**
     * Right-clicking (or Shift+F10 / the Menu key on) an event block — the host
     * owns the menu, since what an event can be done to is route knowledge
     * (charge, split, unschedule…). `at` is in VIEWPORT coordinates, ready for
     * a point-anchored `ContextMenu`; keyboard invocation reports the block's
     * own top-left corner. Omit to leave the browser's native menu alone.
     */
    oncontextmenu?: (box: BookingBox, at: { x: number; y: number }) => void;
    /** Clicking empty grid space. Omit to leave the background inert. */
    onslot?: (day: string, time: string, resourceId: string | null) => void;
    /** Pressing a week column's day name (a toggle button when given). Omit = plain text. */
    onday?: (day: string) => void;
    /** The day whose name reads as pressed and whose column is tinted. */
    selectedDay?: string | null;
    /** Free times drawn as buttons in the week grid; pressing one reports it through `onslot`. */
    openSlots?: readonly { start: string; end: string }[];
    /** The time picked so far, drawn over the grid. */
    pickedSlot?: { start: string; end: string } | null;
    /** Agenda closures (spec 147): drawn as a hatched danger band over the closed
     *  time of every column of that day, with the reason as a label. */
    closures?: CalendarClosure[];
    /** Reopen one closed day, or (`group`) every day closed with it. Resolve to
     *  whether the server accepted it; the band hides meanwhile. Omit = read-only. */
    onreopen?: (closure: CalendarClosure, opts: { group: boolean }) => Promise<boolean>;
    /** Route-specific chips inside the hover card (POS stock accrual). */
    chips?: Snippet<[CalendarBooking]>;
    /** Route-specific actions in the hover card footer (POS charge/complete/…). */
    actions?: Snippet<[CalendarBooking, { touch: boolean }?]>;
    /**
     * Working hours for off-hours shading: resourceId → weekday (0 = Sunday)
     * → `[open, close]` in minutes from midnight; a missing weekday = closed,
     * a resource missing from the map = no schedule (never shaded).
     * Resource columns shade their own hours; day/aggregate columns shade
     * outside the envelope (earliest open → latest close) of every scheduled
     * resource. Omit to leave the grid unshaded.
     */
    hours?: Record<string, Partial<Record<number, [number, number]>>>;
    /**
     * Drag (move across time / day / resource) or resize (end) commit. Omit to
     * keep boxes static.
     *
     * `opts` carries the other three shapes a drag can commit as — a move that
     * deliberately overrides a clash, a MERGE into another event's visit, a
     * DETACH out of one — so the route keeps ONE booking-mutation function while
     * the dialogs that produce them stay here. Return the server's structured
     * 409 (`{ conflicts }`) to have this component open its conflict dialog;
     * return nothing when the move landed.
     */
    onmove?: (
      id: string,
      next: { start: string; end: string; resourceId: string },
      opts?: MoveOpts,
    ) => void | Promise<void | MoveResult>;
    /** An external draggable (dataTransfer `CALENDAR_DROP_MIME`) dropped on the
     *  grid: its payload string + the snapped slot. Omit to refuse drops. */
    ondropexternal?: (
      payload: string,
      day: string,
      time: string,
      resourceId: string | null,
    ) => void | Promise<void>;
    /** Submitted tickets for the window. Present = the toolbar offers the
     *  "Invoiced | Scheduled" split; `split` decides whether it is on. */
    invoices?: CalendarInvoice[];
    split?: boolean;
    onsplit?: (split: boolean) => void;
    /** Subdivide every day/resource column (owner ask 2026-10-02) by a
     *  built-in select column (`ColorSource`: each distinct value in the loaded
     *  window gets a subcolumn) or by one of the org's own custom SELECT columns
     *  on appointments (`prop:<propertyId>`: one subcolumn per option, set per
     *  event and WRITTEN by a drop). `'none'` = off. The kebab offers the picker
     *  only when `onsubby` is given (the page persists it). */
    subBy?: string;
    onsubby?: (source: string) => void;
    /** The page's shared custom-column store (so its table/board views and
     *  this grid agree); omitted = the grid keeps a private one. */
    customValues?: BookingCustomValues;
    /** Route-specific toolbar controls (e.g. the tag filter), right-aligned. */
    tools?: Snippet;

    // ── The configurable contract (spec S1, 2026-09-27) ───────────────────────
    // Everything below is OPTIONAL and every default reproduces what
    // `/pos/appointments` does today, so the POS surface passes none of it.

    /** Behaviour switches — see `./calendar-features.ts` for the defaults table.
     *  Anything omitted keeps today's behaviour. */
    features?: Partial<CalendarFeatures>;
    /** Grid geometry. These drive the px arithmetic AND the matching `--cal-*`
     *  custom properties on the root, so the two can never drift apart. */
    startHour?: number;
    endHour?: number;
    pxPerHour?: number;
    /** Dragging the time gutter rescales the hours (down = taller, up =
     *  shorter) and reports the result here; the page persists it like
     *  `weekDays`. Without it the gesture still works for the session. */
    onpxperhour?: (px: number) => void;
    /** Snap step for slot clicks, drags and resizes, in minutes. */
    snapMin?: number;
    monthRowRem?: number;
    headHeightPx?: number;
    gutterPx?: number;
    /** Status → semantic tone. A surface with its own status vocabulary maps it
     *  here; an unmapped status reads neutral. */
    statusTones?: Record<string, CalendarTone>;
    bookingLifecycle?: boolean;
    /** Tone → the border colour the `status` colour source paints as a sliver. */
    toneBorders?: Record<string, string>;
    /** Which colour sources the kebab's pickers offer, in this order. Default =
     *  all of them. */
    colorSources?: readonly ColorSource[];
    /** The hover-card / event-block field catalogs — a surface that shows other
     *  rows passes its own (order = the default order). */
    hoverFieldCatalog?: readonly HoverField[];
    blockFieldCatalog?: readonly BlockField[];
    /** The body of an event block, replacing the configurable line stack. */
    block?: Snippet<[CalendarBooking, BookingBox]>;
    /** The WHOLE hover card of a single booking, replacing the built-in one. */
    hoverCard?: Snippet<[CalendarBooking, BookingBox]>;
    /** The whole hover card of a CONTAINER visit. */
    visitCard?: Snippet<[BookingBox]>;
    /** Toolbar controls before the view switcher (left-aligned). */
    toolbarStart?: Snippet;
    /** Appended inside the options kebab, below the built-in sections. */
    kebabItems?: Snippet;
    /** Phone toolbar: one 48 px row (date, view, `tools`, "…") with sheets in
     *  place of popovers, and the week strip beneath. Default = desktop toolbar. */
    compact?: boolean;
    /** Count shown on the compact "…" button (a host's pending items). */
    kebabBadge?: number | null;
    /** A dot on the compact "…" button: something there needs attention. */
    kebabAttention?: boolean;
    /** The agenda view's empty state. Default = a one-line i18n message. */
    empty?: Snippet;
    /** A box was clicked, whatever happened next (a drawer, nothing).
     *  `onopen` is the navigation; this is the observation. */
    onselect?: (bookingId: string) => void;
    /** Landed on the root element, so a caller can override the public
     *  `--cal-*` custom properties documented above. */
    class?: string;
    style?: string;
    /** Any other attribute (`data-*`, `aria-*`, …) is spread onto the root. */
    [key: string]: unknown;
  }

  let {
    view: viewProp,
    date,
    timeZone,
    mutationScope,
    bookings,
    resources,
    eventTypes,
    kinds = [],
    tagOptions = [],
    categories = [],
    blockColorBy = DEFAULT_BLOCK_SOURCE,
    sliverColorBy = DEFAULT_SLIVER_SOURCE,
    oncolorby,
    onview,
    ondate,
    onrange,
    anchor: anchorProp,
    onanchor,
    busy = false,
    windows = [],
    onwindowretry,
    weekDays = 7,
    onweekdays,
    onopen,
    oncontextmenu,
    onslot,
    onday,
    selectedDay = null,
    openSlots = [],
    pickedSlot = null,
    closures = [],
    onreopen,
    chips,
    actions,
    hours,
    onmove,
    ondropexternal,
    invoices,
    split = false,
    onsplit,
    subBy = 'none',
    onsubby,
    customValues: customValuesProp,
    tools,
    features: featureProp,
    startHour = DEFAULT_START_HOUR,
    endHour = DEFAULT_END_HOUR,
    pxPerHour = DEFAULT_PX_PER_HOUR,
    onpxperhour,
    snapMin = DEFAULT_SNAP_MIN,
    monthRowRem = DEFAULT_MONTH_ROW_REM,
    headHeightPx = DEFAULT_HEAD_HEIGHT_PX,
    gutterPx = DEFAULT_GUTTER_PX,
    statusTones = DEFAULT_STATUS_TONES,
    bookingLifecycle = false,
    toneBorders = DEFAULT_TONE_BORDERS,
    colorSources = COLOR_SOURCES,
    hoverFieldCatalog = HOVER_FIELDS,
    blockFieldCatalog = BLOCK_FIELDS,
    block,
    hoverCard,
    visitCard,
    toolbarStart,
    kebabItems,
    compact = false,
    kebabBadge = null,
    kebabAttention = false,
    empty,
    onselect,
    class: klass,
    style: styleProp,
    ...rest
  }: Props = $props();
  const uid = $props.id();

  const feat = $derived(resolveFeatures(featureProp));

  // ── Time-axis scale (owner ask 2026-10-02) ─────────────────────────────────
  // Drag the gutter DOWN to stretch the hours apart (space crowded events out),
  // UP to compress them. `pxPerHour` is the caller's value; the gesture
  // overrides it locally and hands the result to `onpxperhour` on release, so
  // the page persists it exactly like `weekDays`. Every px computation below
  // reads `hourPx`, never the prop, so the grid, gutter, now-line, drags and
  // snaps can never disagree mid-gesture.
  let hourPxLocal = $state<number | null>(null);
  // `.by`: `minHourPx` is declared below (it needs HOURS); the closure defers the read.
  const hourPx = $derived.by(() => Math.max(minHourPx, hourPxLocal ?? pxPerHour));
  $effect(() => {
    void pxPerHour;
    untrack(() => (hourPxLocal = null));
  });
  const clampPx = (px: number) => Math.round(Math.min(PX_PER_HOUR_MAX, Math.max(minHourPx, px)));
  let axisEl = $state<HTMLElement | null>(null);
  let scaling = $state<{ y0: number; px0: number; scroll0: number; anchorMin: number } | null>(
    null,
  );
  function beginScale(e: PointerEvent) {
    // Mouse only: on touch the gutter pans (a swipe there must not rescale and save the hours).
    if (e.pointerType !== 'mouse' || e.button !== 0 || !scrollEl || !axisEl) return;
    // Minutes under the pointer when the gesture starts — that instant stays
    // put on screen while the track grows/shrinks around it.
    const trackTop = axisEl.getBoundingClientRect().top + headHeightPx;
    scaling = {
      y0: e.clientY,
      px0: hourPx,
      scroll0: scrollEl.scrollTop,
      anchorMin: Math.max(0, ((e.clientY - trackTop) / hourPx) * 60),
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }
  async function moveScale(e: PointerEvent) {
    if (!scaling || !scrollEl) return;
    // Multiplicative: the same hand travel feels the same at 30px/h and 200px/h.
    const next = clampPx(scaling.px0 * 2 ** ((e.clientY - scaling.y0) / 160));
    if (next === hourPx) return;
    hourPxLocal = next;
    await tick();
    scrollEl.scrollTop = scaling.scroll0 + (scaling.anchorMin / 60) * (next - scaling.px0);
  }
  function endScale() {
    if (!scaling) return;
    scaling = null;
    onpxperhour?.(hourPx);
  }
  /** Keyboard twin of the drag (the gutter is a slider). */
  function keyScale(e: KeyboardEvent) {
    const step = { ArrowDown: 4, ArrowUp: -4, PageDown: 16, PageUp: -16 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    hourPxLocal = clampPx(hourPx + step);
    onpxperhour?.(hourPx);
  }
  /** The view actually RENDERED: `agenda` needs its feature flag, so a URL
   *  carrying `?view=agenda` on a surface that never enabled it falls back to
   *  the week grid instead of rendering nothing. Every branch below reads this,
   *  never the raw prop. */
  const view = $derived(viewProp === 'agenda' && !feat.agenda ? 'week' : viewProp);
  const agendaOn = $derived(view === 'agenda');

  const HOURS = $derived(Array.from({ length: endHour - startHour + 1 }, (_, i) => startHour + i));
  const TRACK_H = $derived(HOURS.length * hourPx);
  /** Smallest `pxPerHour` the gutter/keyboard scale will go to (owner ask
   *  2026-10-12): the old fixed `PX_PER_HOUR_MIN` left the configured hour
   *  range far shorter than the grid's own visible height at minimum zoom.
   *  `gridViewportH` tracks `scrollEl`'s height, so a window resize re-clamps
   *  it too; `hourPx` below floors the PERSISTED value at this min on load. */
  const minHourPx = $derived.by(() =>
    minPxPerHour({
      viewportPx: gridViewportH,
      headPx: headHeightPx,
      hourCount: HOURS.length,
      floorPx: PX_PER_HOUR_MIN,
      ceilPx: PX_PER_HOUR_MAX,
    }),
  );
  const eventTitle = (id: string) => eventTypes.find((e) => e.id === id)?.title ?? '—';
  const resourceName = (id: string) => resources.find((r) => r.id === id)?.name ?? '—';

  // ── Interchangeable event colouring (owner directive 2026-09-25) ──
  // Every option is a select-type column that carries its own colour; `status`
  // alone keeps the fixed semantic tone ramp. Labels reuse each column's
  // existing i18n key.
  const colorCtx = $derived({ resources, eventTypes, kinds });
  // Each option also names WHERE its colour comes from (owner directive
  // 2026-09-25) using the entity name the app already shows users — the
  // `sched_*_title` nav/page headings, not raw SQL table names — and carries the
  // column's values so the picker can preview them on hover/focus.
  const colorOptions = $derived.by<ColorSourceOption[]>(() => {
    const data = { statusLabel, kinds, resources, eventTypes, tags: tagOptions, categories };
    // `colorSources` restricts WHICH sources the picker offers (a surface with no
    // product categories has nothing to colour by), in the caller's own order.
    const allowed = new Set<string>(colorSources);
    return (
      [
        { value: 'status', label: m.sched_cal_status(), source: m.sched_bookings_title() },
        { value: 'kind', label: m.sched_kind_label(), source: m.sched_kinds_title() },
        { value: 'staff', label: m.cal_staff(), source: m.cal_staff() },
        { value: 'service', label: m.sched_cal_service(), source: m.sched_eventTypes_title() },
        { value: 'tags', label: m.tags_label(), source: m.tags_label() },
        {
          value: 'category',
          label: m.fin_col_category(),
          source: m.cal_color_source_categories(),
        },
        { value: 'none', label: m.sched_none(), source: '' },
      ] as const
    )
      .filter((o) => allowed.has(o.value))
      .sort((a, b) => colorSources.indexOf(a.value) - colorSources.indexOf(b.value))
      .map((o) => ({ ...o, values: previewValues(o.value, data) }));
  });
  const colorSourceOf = (value: string | number): ColorSource =>
    (colorOptions.some((i) => i.value === value) ? value : DEFAULT_BLOCK_SOURCE) as ColorSource;

  /** Organization calendar day of an absolute instant. */
  const dayOf = (iso: string) => instantDateKey(new Date(iso), timeZone);
  /** 24-hour, like the `{h}:00` gutter these chips are laid over — and pinned to
   *  the paraglide locale rather than the browser's. */
  const hhmm = (iso: string) => formatTime(iso, timeZone);
  /** A block this tall (px) has room for the status line under its other rows. */
  // Time, service, client and status lines: a shorter block would clip the status line.
  const STATUS_LINE_MIN_PX = 72;
  /** One more caption line: the "N cancelled" line or the bottom clip marker. */
  const STATUS_LINE_EXTRA_PX = 16;
  function minutesOf(iso: string): number {
    const parts = instantParts(new Date(iso), timeZone);
    return parts.hour * 60 + parts.minute;
  }

  const dateKeyCarrier = (key: string) => new Date(`${key}T12:00:00.000Z`);
  const formatDateKey = (key: string, opts: Intl.DateTimeFormatOptions) =>
    formatDate(dateKeyCarrier(key), { ...opts, timeZone: 'UTC' });

  const days = $derived(calendarDays(date, view));

  // ── The runway (week) ───────────────────────────────────────────────────
  // Owner ask 2026-09-25: "implement infinite calendar scrolling … the scrolling
  // experience (either through scrolling or through the nav buttons) should be
  // SMOOTH. No latency." So week view stops being a window that navigates:
  // every day of ±1 year is a column on one runway, the scroller slides over it
  // with `scroll-snap` day steps, and only the columns near the viewport exist
  // in the DOM. `ondate` follows the scroll with a shallow URL replace and
  // `onrange` tells the page which weeks to have loaded — no load re-run.
  // Day view is untouched; MONTH runs the same runway on the y axis (see the
  // month section below).
  const runway = $derived(view === 'week');
  /** Shortest a block is drawn. A finger needs a little more than a cursor, but
   *  never the 44px a phone gives every button (the grid opts out: `data-dense`). */
  const BLOCK_MIN_PX = 18;
  const BLOCK_MIN_PX_COARSE = 24;
  let coarse = $state(false);
  $effect(() => {
    const mq = matchMedia('(pointer: coarse)');
    coarse = mq.matches;
    const onchange = (e: MediaQueryListEvent) => (coarse = e.matches);
    mq.addEventListener('change', onchange);
    return () => mq.removeEventListener('change', onchange);
  });
  const blockMinPx = $derived(coarse ? BLOCK_MIN_PX_COARSE : BLOCK_MIN_PX);
  /** Where a week-view runway opens for `d`: the Monday of its week; the phone
   *  layout (three days per screen) starts on `d` itself. */
  const anchorDay = (d: string) => (compact ? d : mondayOf(d));
  /** Narrowest a subcolumn may get before the runway shows FEWER days than
   *  `weekDays` asks for — six status lanes inside a seventh of the screen
   *  were 18px hairlines with one-letter labels (browser QA 2026-10-02). */
  const MIN_SUB_PX = 64;
  /** Columns per screen that keep `n` lanes at `MIN_SUB_PX` or wider: the
   *  `weekDays` preference (2..14, default 7), reduced while subcolumns would
   *  otherwise fall under the floor. */
  const fitCount = (n: number) =>
    n < 2 || innerW <= 0
      ? weekDays
      : Math.max(1, Math.min(weekDays, Math.floor(innerW / (n * MIN_SUB_PX))));
  /** The lane count this session's lane WIDTH was frozen at — the first
   *  subdivision of the current axis (HC-018). 0 = not subdivided. */
  const baseN = $derived.by(() =>
    laneSession.axis === subBy && laneSession.baseN
      ? laneSession.baseN
      : subs.length > 1
        ? subs.length
        : 0,
  );
  /** Frozen per-session lane width (px): a lane keeps the width it was first
   *  laid out with. A lane appended by a later week WIDENS the column
   *  (`colW = subs × laneW`) and shows fewer days, instead of redividing every
   *  visible day under the operator (HC-018). Re-measured only when the
   *  scroller itself resizes or `weekDays` changes — never because data
   *  arrived. 0 = nothing frozen. */
  const laneW = $derived.by(() => (baseN > 1 && innerW > 0 ? innerW / fitCount(baseN) / baseN : 0));
  const laneGrown = $derived.by(() => laneW > 0 && subs.length > baseN);
  /** Columns visible per screen. */
  const visibleCount = $derived.by(() =>
    laneGrown
      ? Math.max(1, Math.min(weekDays, Math.floor(innerW / (subs.length * laneW))))
      : fitCount(subs.length),
  );
  /** Kebab "Days per screen" stepper — clamps and reports the new preference;
   *  a no-op without `onweekdays` (the page owns persisting it). */
  function stepWeekDays(delta: number) {
    const next = Math.min(WEEK_DAYS_MAX, Math.max(WEEK_DAYS_MIN, weekDays + delta));
    if (next !== weekDays) onweekdays?.(next);
  }
  let scrollEl = $state<HTMLElement | null>(null);
  /** Scroller height for `minHourPx` above — independent of the month-view
   *  `viewH` measurement below (that one only runs in month view). */
  let gridViewportH = $state(0);
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    const measure = () => (gridViewportH = el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  });
  /** Column width in px, `(scroller − gutter) / visibleCount`; 0 until measured
   *  (SSR + first paint), which is when the plain flex layout still applies. */
  /** Scroller content width minus the gutter — what the columns share. */
  let innerW = $state(0);
  const colW = $derived.by(() =>
    innerW > 0 ? Math.max(1, laneGrown ? subs.length * laneW : innerW / visibleCount) : 0,
  );
  /** The scroller's `scrollLeft`, written at most ONCE PER FRAME — drives the
   *  range label only. */
  let scrollX = $state(0);
  /** The `scrollLeft` the RENDERED window is built from — written only when a
   *  scroll settles (or on a programmatic jump). Never per frame: adding or
   *  removing snap areas while a smooth scroll is in flight makes Chrome
   *  re-snap to the nearest column and abandon the animation, which cut a
   *  six-week "Today" jump short at twelve columns. */
  let renderX = $state(0);
  /** Runway origin: 52 weeks behind the Monday the calendar opened on. It must
   *  stay independently mutable — deriving it from `date` would slide the whole
   *  runway out from under the scroller on every settled scroll. */
  // svelte-ignore state_referenced_locally
  let runwayStart = $state(dayAt(mondayOf(date), -RUNWAY_BEHIND));
  const measured = $derived(runway && colW > 0);
  /** The caller's saved runway position, consumed by the FIRST measurement
   *  only (a later day → week switch inside this mount anchors on `date`
   *  again). Read once: a page keeps echoing the last `onanchor` payload
   *  back, which must never re-anchor a live runway. */
  let pendingAnchor = $state(untrack(() => anchorProp));
  /** Where the grid opens — the saved first visible day when it lies on the
   *  runway, else `date`'s Monday — and the fallback window before the first
   *  measurement. */
  const anchorIndex = $derived.by(() => {
    if (pendingAnchor) {
      const i = dayIndex(runwayStart, pendingAnchor.firstDay);
      if (i >= 0 && i < RUNWAY_DAYS) return i;
    }
    return dayIndex(runwayStart, anchorDay(date));
  });
  const firstIndex = $derived(measured ? Math.round(scrollX / colW) : anchorIndex);
  const range = $derived(
    measured
      ? renderedRange(renderX, colW, visibleCount, RUNWAY_DAYS, RENDER_PAD)
      : { first: anchorIndex, last: anchorIndex + visibleCount - 1 },
  );
  // Read as NUMBERS so `columns` below only recomputes when the window actually
  // moves a column, not on every frame of a scroll.
  const renderFirst = $derived(range.first);
  const renderLast = $derived(range.last);
  const visibleDays = $derived(
    runway
      ? Array.from({ length: visibleCount }, (_, k) => dayAt(runwayStart, firstIndex + k))
      : days,
  );

  // ── The runway (month) ──────────────────────────────────────────────────
  // Same contract as the week runway, one axis over: rows are ISO weeks, the
  // scroller's `scrollTop` is measured in rows, and `scroll-padding-top` insets
  // the snapport by the sticky weekday header — which is what makes
  // `scrollTop === rowIndex * rowH` exactly as `scrollLeft === columnIndex * colW`
  // holds there.
  const monthRunway = $derived(view === 'month');
  /** Row height in px, measured off the first rendered row (the CSS var
   *  `--cal-month-row` owns the value); 0 until measured, which is when the plain
   *  6-row flow grid below still applies. */
  let rowH = $state(0);
  /** Scroller height, for how many whole rows are on screen. */
  let viewH = $state(0);
  /** The scroller's `scrollTop`, written at most ONCE PER FRAME — drives the
   *  month label only. */
  let scrollY = $state(0);
  /** The `scrollTop` the RENDERED rows are built from — written only when a
   *  scroll settles. Never per frame, for the same reason as `renderX`: adding
   *  or removing snap areas mid-animation makes Chrome re-snap and abandon a
   *  smooth scroll. */
  let renderY = $state(0);
  /** Runway origin: 52 weeks behind the week of the date the calendar opened on.
   *  Independently mutable, like `runwayStart` — deriving it from `date` would
   *  slide the runway out from under the scroller on every settled scroll. */
  // svelte-ignore state_referenced_locally
  let monthRowStart = $state(rowAt(date, -MONTH_BEHIND));
  const monthMeasured = $derived(monthRunway && rowH > 0);
  /** The row the month view opens on: the one holding the FIRST of `date`'s
   *  month, so it opens showing that whole month rather than `date`'s own week
   *  with the next month under it. */
  const anchorRow = $derived(rowIndex(monthRowStart, `${date.slice(0, 7)}-01`));
  /** Rows on screen under the sticky weekday header — `ceil`, so a partially
   *  visible bottom row counts (it is showing bookings, so it belongs to the
   *  label and to the loaded range). 6 = the classic grid, the pre-measurement
   *  fallback. */
  const visibleRows = $derived(
    rowH > 0 ? Math.max(1, Math.ceil((viewH - headHeightPx) / rowH)) : 6,
  );
  const firstRow = $derived(monthMeasured ? Math.round(scrollY / rowH) : anchorRow);
  const rowRange = $derived(
    monthMeasured
      ? renderedRange(renderY, rowH, visibleRows, RUNWAY_ROWS, MONTH_PAD)
      : { first: anchorRow, last: anchorRow + 5 },
  );
  // Read as NUMBERS so `monthRows` only recomputes when the window actually
  // moves a row, never on a frame of a scroll.
  const rowFirst = $derived(rowRange.first);
  const rowLast = $derived(rowRange.last);
  const visibleMondays = $derived(
    Array.from({ length: visibleRows }, (_, r) => rowAt(monthRowStart, firstRow + r)),
  );
  /** Every day on screen — what the date picker highlights in month view. */
  const monthVisibleDays = $derived(
    visibleMondays.flatMap((monday) => Array.from({ length: 7 }, (_, d) => dayAt(monday, d))),
  );
  /** `YYYY-MM` the visible rows mostly belong to: the label, and what decides
   *  which cells are "outside the month" and dim. */
  // Phones can still show more than a month of rows; the label follows the first six.
  const labelMonth = $derived(majorityMonth(compact ? visibleMondays.slice(0, 6) : visibleMondays));

  let raf = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Previous `colW`, so a resize or a `weekDays` change keeps the same first
   *  day under the gutter instead of jumping to wherever the old pixels now
   *  point; 0 means "no measurement to carry over — anchor on `date`". */
  let lastColW = 0;
  $effect(() => {
    const el = scrollEl;
    if (!runway) {
      // Day view took over: forget the measurement. Its `scrollLeft` means
      // resource columns, so the week views must re-anchor on `date` when they
      // come back rather than carry a meaningless pixel offset across.
      lastColW = 0;
      return;
    }
    if (!el) return;
    // `visibleCount` is read here on purpose: a view switch must re-measure.
    const measure = () => (innerW = el.clientWidth - gutterPx);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      clearTimeout(settleTimer);
      raf = 0;
    };
  });
  $effect(() => {
    const el = scrollEl;
    const w = colW;
    if (!runway || !el || w <= 0) return;
    const prev = lastColW;
    lastColW = w;
    if (prev === w) return;
    // Re-anchor by DAY, never by pixel: when the column width changes (first
    // measurement, sidebar settling, a window resize) every rendered column's
    // `left` moves, and the mandatory x-snap re-selects a column from the OLD
    // pixel position against the NEW layout — which is how the grid once
    // drifted seven weeks on load. So: keep the first visible index, render the
    // window around it first (`scrollX`), and only then scroll there.
    const index =
      prev === 0 ? untrack(() => anchorIndex) : Math.round(untrack(() => scrollX) / prev);
    // The saved time-axis offset, for the one mount it was handed to.
    const top = prev === 0 ? (untrack(() => pendingAnchor)?.scrollTop ?? 0) : undefined;
    scrollX = renderX = index * w;
    void tick().then(() => {
      // A `top` only when the week views are taking over (`prev === 0`): the
      // month runway leaves a scrollTop of thousands of pixels behind, which the
      // browser clamps to the middle of the (much shorter) time axis instead of
      // opening at startHour — or at the saved anchor.
      el.scrollTo({ left: index * w, ...(top === undefined ? {} : { top }) });
      if (prev === 0) {
        pendingAnchor = undefined;
        emitRange();
      }
    });
  });

  /** Previous `rowH`, so a row-height change re-anchors on the same row instead
   *  of on whatever the old pixels now point at; 0 = nothing to carry over. */
  let lastRowH = 0;
  let monthRowsEl = $state<HTMLElement | null>(null);
  $effect(() => {
    const el = scrollEl;
    const rows = monthRowsEl;
    if (!monthRunway) {
      // Week/day view took over: forget the measurement, exactly as the week
      // effect drops `lastColW`. Their `scrollTop` means the TIME axis, so month
      // must re-anchor on `date` when it comes back.
      lastRowH = 0;
      return;
    }
    if (!el || !rows) return;
    // The row height itself comes from CSS (`--cal-month-row`), so it is read
    // off the first rendered row rather than computed here — a media query may
    // change it and the runway arithmetic follows.
    const measure = () => {
      viewH = el.clientHeight;
      const h = (rows.firstElementChild as HTMLElement | null)?.getBoundingClientRect().height ?? 0;
      if (h > 0) rowH = h;
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(rows);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      clearTimeout(settleTimer);
      raf = 0;
    };
  });
  $effect(() => {
    const el = scrollEl;
    const h = rowH;
    if (!monthRunway || !el || h <= 0) return;
    const prev = lastRowH;
    lastRowH = h;
    if (prev === h) return;
    // Re-anchor by ROW, never by pixel — the week runway's lesson on the other
    // axis: every rendered row's `top` moves, and mandatory y-snap would re-select
    // a row from the OLD pixel position against the NEW layout.
    let index = prev === 0 ? untrack(() => anchorRow) : Math.round(untrack(() => scrollY) / prev);
    if (index < 0 || index >= RUNWAY_ROWS) {
      // The focused month is off the runway — a week-runway scroll of more than a
      // year followed by a switch to month. Re-anchor the origin on it, exactly
      // as `goToMonthRow` does, instead of letting the scroll clamp to an edge.
      monthRowStart = rowAt(
        rowAt(
          untrack(() => monthRowStart),
          index,
        ),
        -MONTH_BEHIND,
      );
      index = MONTH_BEHIND;
    }
    scrollY = renderY = index * h;
    void tick().then(() => {
      el.scrollTo({ top: index * h });
      if (prev === 0) emitMonthRange();
    });
  });

  function onScroll() {
    if (!runway && !monthRunway) return;
    scrolling = true;
    // ONE state write per animation frame (the rendered window + the range
    // label follow the scroll); nothing else is written per scroll event.
    if (!raf)
      raf = requestAnimationFrame(() => {
        raf = 0;
        const el = scrollEl;
        if (!el) return;
        if (monthRunway) {
          if (el.scrollTop !== scrollY) scrollY = el.scrollTop;
        } else {
          if (el.scrollLeft !== scrollX) scrollX = el.scrollLeft;
          axisScrollTop = el.scrollTop;
        }
      });
    if (!HAS_SCROLLEND) {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(settle, 120);
    }
  }
  /** Scrolling stopped: reflect the landed week/month in the URL and in the cache. */
  function settle() {
    scrolling = false;
    if (monthRunway) {
      settleMonth();
      return;
    }
    const el = scrollEl;
    if (!el || !runway || colW <= 0) return;
    scrollX = renderX = el.scrollLeft;
    axisScrollTop = el.scrollTop;
    const day = dayAt(runwayStart, Math.round(el.scrollLeft / colW));
    if (day !== date) ondate(day, { silent: true });
    emitRange();
    emitAnchor();
  }
  /** The time-axis offset as of the last scroll frame — kept off the DOM so the
   *  destroy-time report below never reads a detached element. */
  let axisScrollTop = 0;
  /** Report where the week runway sits (HC-016): on every settle, and once more
   *  as the grid unmounts (a vertical scroll alone may not have settled). */
  function emitAnchor() {
    if (!runway || colW <= 0) return;
    onanchor?.({
      firstDay: dayAt(runwayStart, Math.round(scrollX / colW)),
      scrollTop: axisScrollTop,
    });
  }
  onDestroy(emitAnchor);
  function emitRange() {
    if (!runway) return;
    onrange?.(dayAt(runwayStart, firstIndex), dayAt(runwayStart, firstIndex + visibleCount - 1));
  }
  /** The month runway landed on a row: the focused date becomes its Monday (a
   *  shallow URL replace, never a load) and the visible Monday…Sunday span is
   *  what the page's week cache loads around — `calendarLoadDays(day, 'month')`
   *  already covers an arbitrary Monday-anchored range. */
  function settleMonth() {
    scrolling = false;
    const el = scrollEl;
    if (!el || !monthRunway || rowH <= 0) return;
    scrollY = renderY = el.scrollTop;
    const monday = rowAt(monthRowStart, Math.round(el.scrollTop / rowH));
    if (monday !== date) ondate(monday, { silent: true });
    emitMonthRange();
  }
  // TODO(handoff): the reported range is exactly what is ON SCREEN, while the
  // rendered window is MONTH_PAD rows wider on each side — so a prev/next month
  // step (4–6 rows) can land on one or two rows the page has not fetched yet and
  // they paint empty until the settle that follows loads them. The week runway
  // has the same shape of gap (RENDER_PAD is three weeks, the page prefetches
  // one), and widening the reported range trades it for ~12 week fetches per
  // settle, so the fix is a separate prefetch hook (a "warm these weeks" callback
  // distinct from "these weeks are visible") rather than a wider `onrange`.
  // Ledger: meta-repo `proposals/2026-09-25-hub-pos-calendar-color-followups.md`.
  function emitMonthRange() {
    if (!monthRunway) return;
    const first = rowAt(monthRowStart, firstRow);
    onrange?.(first, dayAt(first, visibleRows * 7 - 1));
  }
  /** Prev/next: one screenful of columns in week view, one whole MONTH in month
   *  view (the row holding the 1st of the next/previous month, so a step never
   *  drifts with the 4-, 5- or 6-row length of a month grid). Natively smooth
   *  either way — never a navigation. */
  function step(delta: number) {
    if (monthRunway) {
      // Before the first measurement there is no runway to scroll: navigate, the
      // same fallback day view uses.
      if (rowH <= 0) {
        ondate(shiftCalendarDate(date, view, delta));
        return;
      }
      void goToMonthRow(rowIndex(monthRowStart, shiftCalendarMonth(`${labelMonth}-01`, delta)));
      return;
    }
    if (!runway) {
      ondate(shiftCalendarDate(date, view, delta));
      return;
    }
    scrollEl?.scrollBy({ left: delta * visibleCount * colW, behavior: 'smooth' });
  }
  /** Scroll the month runway to row `i`, re-anchoring the runway when that row is
   *  off it. Smooth only while the destination is already rendered — the same
   *  rule (and the same reason) as the week runway's `goToDay`. */
  async function goToMonthRow(i: number) {
    const el = scrollEl;
    if (!el || rowH <= 0) return;
    if (i < 0 || i >= RUNWAY_ROWS) {
      monthRowStart = rowAt(rowAt(monthRowStart, i), -MONTH_BEHIND);
      i = MONTH_BEHIND;
    }
    const smooth = Math.abs(i - firstRow) <= MONTH_PAD;
    if (!smooth) {
      // Render the destination FIRST: mandatory snap clamps an instant scroll to
      // the nearest EXISTING row, so jumping before the window moved lands on the
      // edge of the old one.
      scrollY = renderY = i * rowH;
      await tick();
    }
    el.scrollTo({ top: i * rowH, behavior: smooth ? 'smooth' : 'instant' });
    // An instant scroll fires no scroll event when it lands on the pixel it
    // started from (a just-re-anchored runway), so settling by hand is the only
    // thing that reports the new month; it is idempotent.
    if (!smooth) settleMonth();
  }
  /** "Today" and the date picker. A day outside the runway re-anchors it (and
   *  lands instantly — a smooth scroll across a year is not a UX). */
  export async function goToDay(d: string) {
    if (monthRunway) {
      if (!scrollEl || rowH <= 0) {
        ondate(d);
        return;
      }
      // A month opens on the row holding the 1st of the picked day's month —
      // the same anchor the view opens with, so "Today" reads as THIS month
      // rather than as this week plus most of the next month.
      await goToMonthRow(rowIndex(monthRowStart, `${d.slice(0, 7)}-01`));
      return;
    }
    if (!runway || !scrollEl || colW <= 0) {
      ondate(d);
      return;
    }
    // Week views open on the MONDAY of the picked day's week, exactly as the
    // `?date=` load anchors them — "Today" shows this week, not a Fri–Thu span.
    // (The phone layout opens on the day itself, see `anchorDay`.)
    d = anchorDay(d);
    let i = dayIndex(runwayStart, d);
    if (i < 0 || i >= RUNWAY_DAYS) {
      runwayStart = dayAt(mondayOf(d), -RUNWAY_BEHIND);
      i = dayIndex(runwayStart, d);
    }
    // Smooth only while the destination is already rendered: a longer glide
    // would run over empty runway (the window moves on settle), and a jump of
    // weeks reads as a jump anyway.
    const smooth = Math.abs(i - firstIndex) <= RENDER_PAD;
    if (!smooth) {
      // Render the destination FIRST: the mandatory snap clamps an instant
      // scroll to the nearest EXISTING column, so jumping before the window
      // has moved lands on the edge of the old window instead.
      scrollX = renderX = i * colW;
      await tick();
    }
    scrollEl.scrollTo({ left: i * colW, behavior: smooth ? 'smooth' : 'instant' });
    // An instant scroll updates `scrollLeft` synchronously — and lands on the
    // same pixel it started from when the runway was just re-anchored under it,
    // which fires no scroll event at all. Settling by hand is idempotent and the
    // only thing that reports the (completely different) new week.
    if (!smooth) settle();
  }

  // ── "You are here" (owner ask 2026-09-25) ── one minute-resolution clock feeds
  // BOTH the rule's offset and which column counts as today, so a tab left open
  // past midnight moves the highlight and the rule to the new day column instead
  // of drawing yesterday's time forever.
  const nowMinutesInZone = () => {
    const parts = instantParts(new Date(), timeZone);
    return parts.hour * 60 + parts.minute;
  };
  let today = $state(untrack(() => todayIn(timeZone)));
  let nowMinutes = $state(untrack(nowMinutesInZone));
  $effect(() => {
    void timeZone;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      today = todayIn(timeZone);
      nowMinutes = nowMinutesInZone();
      timer = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    };
    tick();
    return () => clearTimeout(timer);
  });
  /** px offset of the rule inside a track, or `null` when now is off-window. */
  const nowTop = $derived(nowLineTop(nowMinutes, startHour, endHour, hourPx));

  type Placed = BookingBox & {
    top: number;
    height: number;
    lane: number;
    lanes: number;
    /** Subcolumn index / count (1 when subcolumns are off). */
    sub: number;
    subs: number;
  };

  // ── Subcolumns (owner ask 2026-10-02) ──────────────────────────────────────
  // Two kinds of source. A built-in `ColorSource` is a VIEW: the distinct values
  // across the LOADED window (not the visible days — a horizontal scroll must
  // never reshuffle the columns), in the source's own order, unset last. A
  // custom select column (`prop:<id>`) is the org's own event-level
  // classification (`app_table_properties` on `scheduling.bookings`): one
  // subcolumn per option, in option order, and a drop WRITES the option.
  // Read once at init on purpose: the store identity is fixed for the grid's
  // life (a page never swaps it), and a private store must not be recreated.
  const cv = untrack(() => customValuesProp) ?? createBookingCustomValues();
  // ── Options kebab pages (owner ask 2026-10-02: "begin nesting items, everything
  // is crammed on the top level") ──────────────────────────────────────────
  // The root lists one row per setting with its CURRENT value; a row opens
  // that setting's own page (picker / fields list) with a Back header. One
  // Popover, two levels, no nested floating menus to lose on a stray click.
  type KebabPage = 'root' | 'sub' | 'block' | 'sliver' | 'blockFields' | 'cardFields';
  let kebabOpen = $state(false);
  let kebabPage = $state<KebabPage>('root');
  $effect(() => {
    if (!kebabOpen) kebabPage = 'root';
  });
  /** The label a source option shows in the root row ("Status", "Room", "None"). */
  const optionLabel = (options: ColorSourceOption[], value: string) =>
    options.find((o) => o.value === value)?.label ?? m.sched_none();
  let customManagerOpen = $state(false);
  const subProp = $derived(
    subBy.startsWith(PROP_PREFIX)
      ? (cv.selectDefs.find((d) => d.id === subBy.slice(PROP_PREFIX.length)) ?? null)
      : null,
  );
  const subPropOptions = $derived(
    subProp?.rules.type === 'select' ? subProp.rules.options.filter((o) => !o.archivedAt) : [],
  );
  // A private store loads its own definitions; a page-owned one is the page's.
  $effect(() => {
    if (onsubby && !customValuesProp) void cv.load();
  });
  // Values are fetched lazily — only while a custom source is selected, and
  // only for bookings not asked for yet (the runway's week cache turns the
  // list over constantly).
  $effect(() => {
    if (subProp) cv.ensure(effective.map((b) => b.id));
  });
  /** The subcolumn value(s) of one booking under the current source — one
   *  entry per lane it belongs to (several for a multi-tag booking, HC-017);
   *  `[null]` = unclassified. A reclassifying drop paints its custom-column
   *  lane through `optimisticLane` until the command settles, the same way
   *  `optimistic` paints its time (HC-011). */
  function facetsOf(b: CalendarBooking): (string | null)[] {
    if (subProp) return [b.id in optimisticLane ? optimisticLane[b.id] : cv.valueOf(b.id, subProp)];
    if (subBy === 'status' && bookingLifecycle) return [presentedStatus(b)];
    return bookingFacets(subBy as ColorSource, b, colorCtx);
  }
  /** The lane value(s) a whole VISIT box projects into. A visit is several
   *  member services (the "one event, many services" model); `tags` and
   *  `category` are stamped per service (own tag per row, category from each
   *  member's own product), so a box must union every member's facets, not
   *  just the lead's, or an added service's tag/category would never get its
   *  own lane copy. The other axes (staff/service/kind/status) stay
   *  lead-only: staff is identical across members by construction and the
   *  rest are not asked for here. */
  function facetsOfBox(b: BookingBox): (string | null)[] {
    const source = subBy as ColorSource;
    if (source === 'status' && bookingLifecycle) return [presentedBoxStatus(b)];
    if (subProp || (source !== 'tags' && source !== 'category')) return facetsOf(b.lead);
    const ids = new Set<string>();
    for (const m of b.members)
      for (const f of bookingFacets(source, m, colorCtx)) if (f !== null) ids.add(f);
    return ids.size ? [...ids].sort() : [null];
  }
  type Sub = { id: string | null; label: string; color: string | null };
  /** Registry rank of a lane value — the order lanes take at FIRST paint;
   *  unset last. Later arrivals append instead (`mergeLanes`). */
  function laneRank(id: string | null): number {
    if (id === null) return Number.MAX_SAFE_INTEGER;
    if (subProp) return subPropOptions.findIndex((o) => o.id === id);
    switch (subBy as ColorSource) {
      case 'staff':
        return resources.findIndex((r) => r.id === id);
      case 'service':
        return eventTypes.findIndex((e) => e.id === id);
      case 'kind':
        return kinds.findIndex((k) => k.id === id);
      case 'status':
        return Object.keys(statusTones).indexOf(id);
      case 'tags':
        return tagOptions.findIndex((t) => t.id === id);
      case 'category':
        return categories.findIndex((c) => c.name === id);
      default:
        return 0;
    }
  }
  /** Lane label + swatch from the REGISTRY the page already carries (never
   *  from whichever booking happened to load first). */
  function describeLane(id: string | null): Sub {
    if (id === null) return { id, label: m.cal_sub_unset(), color: null };
    if (subProp) {
      const o = subPropOptions.find((x) => x.id === id);
      return { id, label: o?.label ?? '—', color: o?.color ?? null };
    }
    switch (subBy as ColorSource) {
      case 'staff': {
        const r = resources.find((x) => x.id === id);
        return { id, label: r?.name ?? '—', color: r?.color ?? null };
      }
      case 'service': {
        const e = eventTypes.find((x) => x.id === id);
        return { id, label: e?.title ?? '—', color: e?.color ?? null };
      }
      case 'kind': {
        const k = kinds.find((x) => x.id === id);
        return { id, label: k?.name ?? '—', color: k?.color ?? null };
      }
      case 'status':
        return { id, label: statusLabel(id), color: null };
      case 'tags': {
        // The filter's registry first; a tag the registry does not list
        // (inherited, event-scope) falls back to the booking carrying it.
        const t =
          tagOptions.find((x) => x.id === id) ??
          effective.flatMap((b) => b.tags ?? []).find((x) => x.id === id);
        return { id, label: t?.name ?? '—', color: t?.color ?? null };
      }
      case 'category':
        return { id, label: id, color: categories.find((c) => c.name === id)?.color ?? null };
      default:
        return { id, label: '—', color: null };
    }
  }
  /** Every lane value in the LOADED window, in registry order — what the lane
   *  session merges from. A custom column lists its options whether or not a
   *  booking carries each one; a built-in source lists the values seen. */
  const seenLanes = $derived.by<(string | null)[]>(() => {
    if (subBy === 'none' || !onsubby) return [];
    if (subBy.startsWith(PROP_PREFIX)) {
      if (!subProp) return [];
      const ids: (string | null)[] = subPropOptions.map((o) => o.id);
      // The session is append-only (HC-018), so an Unclassified lane recorded
      // while the custom-value bundle is still in flight would stick for the
      // session over a window where every booking IS classified. A booking
      // counts as unclassified only once its own values have come back — or
      // once a drop has optimistically put it there.
      if (
        effective.some(
          (b) => (b.id in optimisticLane || cv.loaded(b.id)) && facetsOf(b)[0] === null,
        )
      )
        ids.push(null);
      return ids;
    }
    const seen = new Set<string | null>();
    for (const b of effective) for (const f of facetsOf(b)) seen.add(f);
    return [...seen]
      .map((id) => ({ id, o: laneRank(id), label: describeLane(id).label }))
      .sort((a, b) => a.o - b.o || a.label.localeCompare(b.label))
      .map((x) => x.id);
  });
  // ── Lane session (HC-018) ──────────────────────────────────────────────────
  // The runway loads and evicts weeks as the operator scrolls, so the values
  // in the loaded window change constantly. The lanes a session has shown are
  // append-only and order-stable: a new value appends (before Unclassified),
  // nothing re-sorts, nothing is dropped because it scrolled out. Changing the
  // axis starts a new session. `$state.raw` so `mergeLanes`' "unchanged ⇒ same
  // array" contract survives (a deep proxy would break the identity check).
  let laneSession = $state.raw<{
    axis: string;
    ids: readonly (string | null)[];
    /** Lane count at the session's first subdivision — freezes `laneW`. */
    baseN: number;
  }>({ axis: '', ids: [], baseN: 0 });
  const laneIds = $derived(
    mergeLanes(laneSession.axis === subBy ? laneSession.ids : [], seenLanes),
  );
  $effect(() => {
    const ids = laneIds;
    const same = laneSession.axis === subBy;
    if (same && laneSession.ids === ids) return;
    laneSession = {
      axis: subBy,
      ids,
      baseN: (same ? laneSession.baseN : 0) || (ids.length > 1 ? ids.length : 0),
    };
  });
  // One value = nothing to classify: a single full-width column, not one
  // labelled subcolumn — at first paint only; a session that already showed
  // two lanes keeps them.
  const subs = $derived<Sub[]>(laneIds.length > 1 ? laneIds.map(describeLane) : []);
  /** What a drop into another subcolumn can WRITE (HC-014): a custom column's
   *  value (`property`), the resource (`resource` — `onmove` already carries
   *  it), or nothing (`view-only`: status, kind, service and tags are
   *  derived views; the ghost stays in its own lane and a foreign lane refuses
   *  the drag visibly instead of silently reducing it to a reschedule). Product
   *  decision for this cluster: `status` stays view-only from a lane drop.
   *  Reads the lane SESSION's `subs` (HC-018), so a session that already showed
   *  two lanes keeps writing even once the window holds a single value. */
  type AxisMode = 'none' | 'property' | 'resource' | 'view-only';
  const axisMode = $derived<AxisMode>(
    subs.length <= 1 ? 'none' : subProp ? 'property' : subBy === 'staff' ? 'resource' : 'view-only',
  );
  const dropReclassifies = $derived(axisMode === 'property' || axisMode === 'resource');
  const viewOnlyAxis = $derived(axisMode === 'view-only');
  /** The subcolumn picker names what a lane drop cannot write. `none` is not a
   *  lane at all, and `staff` writes the resource. */
  const viewOnlySuffix = (o: ColorSourceOption): ColorSourceOption =>
    o.value === 'staff' || o.value === 'none'
      ? o
      : { ...o, label: `${o.label} · ${m.cal_axis_view_only()}` };
  const subOptions = $derived.by<ColorSourceOption[]>(() => [
    ...colorOptions
      .filter((o) => SUBCOLUMN_SOURCES.includes(o.value as ColorSource))
      .map(viewOnlySuffix),
    ...cv.selectDefs.map((d) => ({
      value: PROP_PREFIX + d.id,
      label: d.label,
      source: m.cal_source_custom(),
      values:
        d.rules.type === 'select'
          ? d.rules.options
              .filter((o) => !o.archivedAt)
              .map((o) => ({ name: o.label, color: o.color }))
          : [],
    })),
  ]);

  function pack(list: CalendarBooking[]): Placed[] {
    const subIndex = new Map(subs.map((s, i) => [s.id, i]));
    const subsN = Math.max(1, subs.length);
    const boxes = groupBookings(list).flatMap((b) => {
      const startMin = minutesOf(b.start);
      const endMin = Math.max(startMin + 5, minutesOf(b.end));
      // A merged visit files under its lead — its members share chair, client
      // and (by construction) the box. A box that belongs to SEVERAL lanes (a
      // multi-tag booking, HC-017, or a multi-service visit spanning more than
      // one category) is PROJECTED into each of them as the same record: same
      // `lead.id`, so a drag on any copy is one PATCH and a click one `onopen`;
      // a lane-suffixed `key` only so the DOM tells the copies apart. The
      // agenda is a list, so it never projects.
      // TODO(handoff): HC-017 — while a copy is being dragged only THAT copy
      // takes `.is-dragging` (`drag.boxKey` is the suffixed key); its sibling
      // projection stays put until the drop lands and both move. Dimming every
      // projection of the dragged `lead.id` is a one-line class change once
      // S1's drag block has settled. Ledger: readiness HC-017.
      const lanes =
        subsN > 1 && !agendaOn
          ? [...new Set(facetsOfBox(b).map((f) => subIndex.get(f) ?? 0))]
          : [0];
      return lanes.map((sub, k) => ({
        b: k === 0 ? b : { ...b, key: `${b.key}@${sub}` },
        startMin,
        endMin,
        sub,
      }));
    });
    // Lanes pack INSIDE a subcolumn: two boxes in different subcolumns never
    // overlap on screen, so they must not split each other's width.
    const lanes = boxes.map(() => ({ lane: 0, lanes: 1 }));
    for (let sub = 0; sub < subsN; sub++) {
      const idx = boxes.flatMap((box, i) => (box.sub === sub ? [i] : []));
      const packed = packLanes(
        idx.map((i) => ({ start: boxes[i].startMin, end: boxes[i].endMin })),
      );
      idx.forEach((i, k) => (lanes[i] = packed[k]));
    }
    return boxes.map(({ b, startMin, endMin, sub }, i) => ({
      ...b,
      ...lanes[i],
      sub,
      subs: subsN,
      top: ((startMin - startHour * 60) / 60) * hourPx,
      height: Math.max(blockMinPx, ((endMin - startMin) / 60) * hourPx),
    }));
  }

  /** One box per 15-minute slot: tickets rung up together (a bulk close, one
   *  sale split in two) share a box instead of splitting into hairline lanes;
   *  the hover card lists each of them. */
  type PlacedInvoice = {
    key: string;
    at: string;
    items: CalendarInvoice[];
    total: number;
    currency: string;
    top: number;
    height: number;
    lane: number;
    lanes: number;
  };
  function packInvoices(list: CalendarInvoice[]): PlacedInvoice[] {
    const sorted = [...list].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    const groups = new Map<number, CalendarInvoice[]>();
    for (const inv of sorted) {
      const slot = Math.floor(minutesOf(inv.at) / snapMin) * snapMin;
      groups.set(slot, [...(groups.get(slot) ?? []), inv]);
    }
    const entries = [...groups.entries()];
    const lanes = packLanes(entries.map(([slot]) => ({ start: slot, end: slot + 30 })));
    return entries.map(([slot, items], i) => ({
      key: `${items[0].id}+${items.length}`,
      at: items[0].at,
      items,
      total: items.reduce((sum, i) => sum + i.total, 0),
      currency: items[0].currency,
      ...lanes[i],
      top: ((slot - startHour * 60) / 60) * hourPx,
      height: (30 / 60) * hourPx,
    }));
  }

  type Column = {
    key: string;
    /** Runway column index (week views) — where the column is positioned. */
    index: number;
    label: string;
    sub: string | null;
    dot: string | null;
    day: string;
    resourceId: string | null;
    isToday: boolean;
    events: Placed[];
    /** Only when the split is on and the column has no resource (tickets have none). */
    invoices: PlacedInvoice[] | null;
  };
  // ── Optimistic drop overlay (owner report 2026-09-25: "the event expands to
  // the new time, then contracts to its intended duration") ─────────────────
  // A drop used to wait for the server: the box stayed where it was until the
  // reload landed, and a merged visit moved one member per PATCH so the box
  // visibly grew and shrank on the way. The drop now paints the result FIRST —
  // id → its committed window — and the grid renders through that overlay until
  // the fresh `bookings` prop arrives.
  let optimistic = $state<Record<string, { start: string; end: string; resourceId: string }>>({});
  /** The LANE half of a reclassifying drop's overlay (HC-011): id → the custom
   *  option it was dropped into (null = Unclassified). Set and cleared with
   *  `optimistic` for every member on the same tick, whatever the outcome. */
  let optimisticLane = $state<Record<string, string | null>>({});
  // The overlay is retired ONLY when its own round trip resolves — `onmove`
  // returns after the route's `refresh()` has delivered the server's rows, so
  // the fresh list already carries the move (or, refused, the old slot). It is
  // deliberately NOT keyed on the `bookings` prop's identity: with the runway's
  // week cache that prop turns over mid-flight (a background week landing, an
  // unrelated refresh), and clearing on it made a dragged box snap back to its
  // old slot until the load caught up (owner report 2026-09-26).
  /** What the GRID renders: never a copy, only a re-timed row. Lookups that
   *  must read the server's own state (conflict lines, the hover card) keep
   *  `bookings`. */
  const effective = $derived.by(() =>
    Object.keys(optimistic).length === 0
      ? bookings
      : bookings.map((b) => (optimistic[b.id] ? { ...b, ...optimistic[b.id] } : b)),
  );

  const splitOn = $derived(feat.split && split && invoices !== undefined);
  /** ONE pass over the data per change, not one `filter` per column: the runway
   *  renders up to three screenfuls of columns and holds several weeks of
   *  bookings, so a per-column scan is O(columns × bookings) on every frame the
   *  rendered window moves. */
  function byDay<T>(list: readonly T[], dayOfItem: (item: T) => string): Map<string, T[]> {
    const map = new Map<string, T[]>();
    for (const item of list) {
      const day = dayOfItem(item);
      const bucket = map.get(day);
      if (bucket) bucket.push(item);
      else map.set(day, [item]);
    }
    return map;
  }
  const bookingsByDay = $derived(byDay(effective, (b) => dayOf(b.start)));
  const invoicesByDay = $derived(byDay(invoices ?? [], (i) => dayOf(i.at)));
  const invoicesOn = (day: string, resourceId: string | null) =>
    splitOn && resourceId === null ? packInvoices(invoicesByDay.get(day) ?? []) : null;

  const columns = $derived.by<Column[]>(() => {
    if (view === 'day') {
      const onDay = bookingsByDay.get(date) ?? [];
      // Aggregate column: every booking of the day side by side, including
      // ones with no live resource column of their own (deactivated/removed
      // staff) — the per-resource columns below are otherwise the ONLY way to
      // see a booking, so one dropping a resource silently hid it. Its empty
      // slots create with resourceId:null (no resource preselected).
      //
      // It only earns its width beside TWO or more resource columns (owner
      // 2026-10-06: "when only 1 employee is picked, don't include the TOTAL
      // column"): alone next to one staff column it would merely repeat it.
      // The split view's invoices hang off the aggregate column (resourceId
      // null), so when it is dropped the lone resource column carries them.
      const showAll = resources.length > 1;
      const all: Column = {
        key: '__all__',
        index: 0,
        label: m.cal_col_all(),
        sub: null,
        dot: null,
        day: date,
        resourceId: null,
        isToday: date === today,
        events: pack(onDay),
        invoices: invoicesOn(date, null),
      };
      const perResource = resources.map((r, i) => ({
        key: r.id,
        index: showAll ? i + 1 : i,
        label: r.name,
        sub: null,
        dot: r.color ?? null,
        day: date,
        resourceId: r.id,
        isToday: date === today,
        events: pack(onDay.filter((b) => b.resourceId === r.id)),
        invoices: showAll ? null : invoicesOn(date, null),
      }));
      return showAll ? [all, ...perResource] : perResource;
    }
    // Only the columns inside the rendered window exist; the rest of the runway
    // is width. `index` is the ABSOLUTE runway index (what positions the column
    // and what `scrollLeft` is measured in), not the loop counter.
    return Array.from({ length: Math.max(0, renderLast - renderFirst + 1) }, (_, k) => {
      const index = renderFirst + k;
      const d = dayAt(runwayStart, index);
      return {
        key: d,
        index,
        label: formatDateKey(d, { weekday: 'short' }),
        sub: formatDateKey(d, { day: 'numeric', month: 'short' }),
        dot: null,
        day: d,
        resourceId: null,
        isToday: d === today,
        events: pack(bookingsByDay.get(d) ?? []),
        invoices: invoicesOn(d, null),
      };
    });
  });

  // ── Agenda (spec S1, 2026-09-27) ───────────────────────────────────────────
  // A LIST, not a grid: every VISIBLE day that has something on it, in order,
  // each with its bookings by start time. No runway, no px geometry, no
  // resource columns — it exists for the surfaces (and the phones) where a
  // two-dimensional grid is the wrong shape. The days are the same span the
  // range label names (`visibleDays`), not the wider loaded window, so the
  // list and the label agree; switching to it and back never re-fetches.
  const agendaDays = $derived(new Set(visibleDays));
  // Compact lists EVERY visible day (an empty one gets a "no appointments" row)
  // so a phone user sees the day exists; wider screens keep only busy days.
  const agendaGroups = $derived.by(() =>
    agendaOn
      ? (compact
          ? visibleDays
          : [
              ...new Set([
                ...[...bookingsByDay.entries()].filter(([, l]) => l.length > 0).map(([d]) => d),
                ...shownClosures.map((c) => dayOf(c.start)),
              ]),
            ]
              .filter((day) => agendaDays.has(day))
              .sort()
        ).map((day) => ({
          day,
          boxes: pack(bookingsByDay.get(day) ?? []).sort((a, b) =>
            a.start < b.start ? -1 : a.start > b.start ? 1 : 0,
          ),
        }))
      : [],
  );

  /** One day of the month grid. `boxes` is already capped at `MONTH_CHIPS`; the
   *  rest is `more`, which opens the DAY view rather than growing the cell. */
  type MonthCell = {
    day: string;
    num: number;
    isToday: boolean;
    boxes: BookingBox[];
    more: number;
    /** Tickets rung up that day, while the split is on — the month's signal
     *  for the week view's invoiced column (HC-021). */
    invoiced: number;
    /** Bookings (not visits) that still count — compact only, else 0. */
    active: number;
  };
  const monthRows = $derived.by(() =>
    Array.from({ length: Math.max(0, rowLast - rowFirst + 1) }, (_, k) => {
      const index = rowFirst + k;
      const monday = rowAt(monthRowStart, index);
      return {
        key: monday,
        index,
        cells: Array.from({ length: 7 }, (_, d) => {
          const day = dayAt(monday, d);
          // The SAME one-pass day bucket the week columns read — a rendered
          // window is ~90 cells, so a `filter` per cell is O(cells × bookings).
          // A merged visit collapses to ONE box here too.
          const boxes = groupBookings(bookingsByDay.get(day) ?? []);
          return {
            day,
            num: Number(day.slice(8, 10)),
            isToday: day === today,
            boxes: boxes.slice(0, MONTH_CHIPS),
            more: Math.max(0, boxes.length - MONTH_CHIPS),
            invoiced: splitOn ? (invoicesByDay.get(day)?.length ?? 0) : 0,
            active: compact
              ? (bookingsByDay.get(day) ?? []).filter((b) => !isInactiveMemberStatus(b.status))
                  .length
              : 0,
          } satisfies MonthCell;
        }),
      };
    }),
  );
  /** A month cell's day number and its "+N more" line both open the DAY view on
   *  that date — ONE navigation carrying both the view and the date. */
  const openDay = (day: string) => onview('day', day);
  // ── Month refusal hint (HC-021B) ──────────────────────────────────────────
  // Month never moves a booking: a drag attempt on a chip (4px, same dead zone
  // as the track's drags) or an external draggable over a cell swaps the
  // cell's chips for ONE inline "Open the day to move" action — the transition
  // to the surface that does move — and commits nothing. Mouse: cleared when
  // the pointer leaves the cell; touch: cleared by the next press elsewhere.
  let monthHint = $state<string | null>(null);
  let monthPress: { day: string; x: number; y: number } | null = null;
  function monthChipDown(e: PointerEvent, day: string) {
    if (e.button !== 0) return;
    monthPress = { day, x: e.clientX, y: e.clientY };
  }
  function monthChipMove(e: PointerEvent) {
    if (!monthPress || Math.hypot(e.clientX - monthPress.x, e.clientY - monthPress.y) < 4) return;
    monthHint = monthPress.day;
    monthPress = null;
  }
  const monthChipUp = () => (monthPress = null);
  function monthCellDragOver(e: DragEvent, day: string) {
    if (!e.dataTransfer?.types.includes(CALENDAR_DROP_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
    monthHint = day;
  }
  function monthCellLeave(e: PointerEvent, day: string) {
    if (e.pointerType === 'mouse' && monthHint === day) monthHint = null;
  }
  function monthGridDown(e: PointerEvent) {
    if (monthHint && !(e.target as Element | null)?.closest('.m-hint')) monthHint = null;
  }

  const rangeLabel = $derived.by(() => {
    if (view === 'day') {
      return formatDateKey(date, {
        weekday: compact ? 'short' : 'long',
        day: 'numeric',
        month: compact ? 'short' : 'long',
      });
    }
    // Month: the month the visible rows mostly belong to, formatted exactly like
    // the date picker's own heading.
    if (monthRunway) return formatDateKey(`${labelMonth}-01`, { month: 'long', year: 'numeric' });
    // The RUNWAY's visible window, not the view's old date window: after a
    // scroll the label is the only thing naming where the grid is.
    const same = visibleDays[0].slice(5, 7) === visibleDays[visibleDays.length - 1].slice(5, 7);
    return `${formatDateKey(visibleDays[0], { day: 'numeric', ...(same ? {} : { month: 'short' }) })} – ${formatDateKey(visibleDays[visibleDays.length - 1], { day: 'numeric', month: 'short' })}`;
  });

  const viewItems = $derived([
    { value: 'day', label: m.cal_view_day() },
    { value: 'week', label: m.cal_view_week() },
    { value: 'month', label: m.cal_view_month() },
    ...(feat.agenda ? [{ value: 'agenda', label: m.cal_view_agenda() }] : []),
  ]);

  // ── Date picker (click the range label) ──
  // A picked day just navigates via `ondate`: `calendarDays` (above) already
  // re-anchors work-week/week to the Monday of whatever day it's given, so the
  // same call is correct for every view — no view branch needed here.
  let pickerOpen = $state(false);
  let viewSheetOpen = $state(false);
  /** The compact view sheet's rows. 3 días IS `week` (the host passes
   *  `weekDays={3}` on phones), so the row is named for the columns it shows. */
  const weekName = $derived(weekDays === 3 ? m.cal_compact_view_days3() : m.cal_view_week());
  const compactViews = $derived<{ value: CalendarView; label: string }[]>([
    { value: 'day', label: m.cal_view_day() },
    { value: 'week', label: weekName },
    { value: 'month', label: m.cal_view_month() },
    ...(feat.agenda ? [{ value: 'agenda' as const, label: m.cal_compact_view_list() }] : []),
  ]);
  const viewName = (v: CalendarView) =>
    (compact ? compactViews : viewItems).find((o) => o.value === v)?.label ?? m.cal_view_week();

  // Screen-reader announcement of a view/range change. It waits for the scroll to
  // settle and the range's data to land (so the count is the real one), says
  // nothing until the user has touched the page (first paint and layout
  // measurement are not news), and never repeats the same view + range.
  let announceTimer: ReturnType<typeof setTimeout> | undefined;
  /** True between the first scroll event and the settle that follows. */
  let scrolling = $state(false);
  let announceArmed = false;
  let announcedKey = '';
  $effect(() => {
    const arm = () => (announceArmed = true);
    document.addEventListener('pointerdown', arm, { capture: true, once: true });
    document.addEventListener('keydown', arm, { capture: true, once: true });
    return () => {
      document.removeEventListener('pointerdown', arm, { capture: true });
      document.removeEventListener('keydown', arm, { capture: true });
    };
  });
  $effect(() => {
    const key = `${view}|${rangeLabel}`;
    const waiting = busy || scrolling || windows.some((w) => w.status === 'error');
    void bookingsByDay; // late data re-arms a range that was not announced yet
    clearTimeout(announceTimer);
    if (waiting) return;
    announceTimer = setTimeout(() => {
      if (key === announcedKey) return;
      announcedKey = key;
      if (!announceArmed) return;
      const inRange = monthRunway
        ? (d: string) => d.startsWith(labelMonth)
        : (d: string) => visibleDays.includes(d);
      // TODO(handoff): this counts appointments, so a visit drawn as ONE block with two
      // services is spoken as two. Ledger: meta `proposals/2026-11-21-hub-calendar-phones-followups.md` #14.
      let count = 0;
      for (const [d, list] of bookingsByDay)
        if (inRange(d)) count += list.filter((b) => !isInactiveMemberStatus(b.status)).length;
      const parts = { view: viewName(view), range: rangeLabel };
      announce(
        count === 1
          ? m.sched_range_announce_one(parts)
          : m.sched_range_announce_other({ ...parts, count }),
      );
    }, 300);
  });
  $effect(() => () => clearTimeout(announceTimer));
  /** Month the mini-grid is showing, `YYYY-MM-DD` (day-of-month is ignored) —
   *  seeded once from `date` and reset every time the popover opens; it must
   *  stay independently mutable so the prev/next month buttons can browse
   *  away from `date` without moving the real selection. */
  // svelte-ignore state_referenced_locally
  let pickerAnchor = $state(date);
  $effect(() => {
    if (pickerOpen) pickerAnchor = date;
  });
  const pickerWeekdays = $derived.by(() => {
    const sunFirst = weekdayLabels();
    return [...sunFirst.slice(1), sunFirst[0]]; // Mon..Sun, matching mondayOf()
  });
  /** The day(s) currently on screen — highlighted in the mini-grid. */
  const selectedDays = $derived(new Set(monthRunway ? monthVisibleDays : visibleDays));
  function pickDate(d: string) {
    goToDay(d);
    pickerOpen = false;
  }

  const statusLabel = (status: string): string => bookingStatusLabel(status, bookingLifecycle);
  const presentedStatus = (b: CalendarBooking) =>
    calendarPresentationStatus(b, today, timeZone, bookingLifecycle);
  const presentedBoxStatus = (box: BookingBox) =>
    calendarBoxStatus(box, bookingLifecycle ? today : undefined, timeZone);

  // ── Configurable hover-card rows (per viewer) ─────────────────────────────
  // Same UX as a DataTable column menu: a checkbox per field plus a drag handle
  // to reorder — and it lives in the TOOLBAR KEBAB, next to the event-block
  // section, never inside the card. It shipped inside the card once and the drag
  // was unusable (owner, 2026-09-25: "field editor should be in its own popover,
  // not in the same hover popover — when dragging the elements to reorder, the
  // popover closes and bugs out"): the card is an `interactive` Zag tooltip, so a
  // pointer drag that leaves its content triggers the close intent, and a
  // portalled `Popover` opened from inside it leaves the content by definition.
  // The kebab is a real `Popover` where both problems are absent.
  //
  // TODO(handoff): this is a per-VIEWER preference, not an RBAC restriction —
  // the owner's ask ("some users via rbac don't care about seeing what the
  // appointment cost is") is only half served. Hiding `chips` stops it being
  // rendered, but the accrual values still ship to the browser in the POS
  // page's load data, and any viewer can re-enable the row. Enforcing it needs
  // a permission (e.g. `pos.cost:view`) checked server-side in
  // `/pos/appointments`'s loader plus a prop here that FORCES the field hidden
  // and drops its menu row. Ledger: append to the meta-repo proposal
  // `proposals/2026-09-25-hub-pos-calendar-color-followups.md`.
  let hoverHidden = $state<Set<HoverField | HoverSubField>>(new Set());
  // svelte-ignore state_referenced_locally
  let hoverOrder = $state<HoverField[]>([...hoverFieldCatalog]);
  $effect(() => {
    try {
      const raw = localStorage.getItem(HOVER_FIELDS_KEY);
      const merged = mergeFields(raw ? JSON.parse(raw) : null, hoverFieldCatalog, HOVER_SUB_FIELDS);
      hoverHidden = merged.hidden;
      hoverOrder = merged.order;
    } catch {
      /* per-viewer convenience only — defaults already stand */
    }
  });
  function persist(key: string, hidden: ReadonlySet<string>, order: readonly string[]) {
    try {
      localStorage.setItem(key, JSON.stringify({ hidden: [...hidden], order: [...order] }));
    } catch {
      /* per-viewer convenience only */
    }
  }
  /** Toggle one key in a hidden-set, returning the new set (Svelte needs the
   *  reassignment, and both lists want the identical flip). */
  const toggled = <K extends string>(hidden: ReadonlySet<K>, key: K): Set<K> => {
    const next = new Set(hidden);
    next.has(key) ? next.delete(key) : next.add(key);
    return next;
  };
  function toggleHoverField(key: string) {
    hoverHidden = toggled(hoverHidden, key as HoverField | HoverSubField);
    persist(HOVER_FIELDS_KEY, hoverHidden, hoverOrder);
  }
  function moveHoverField(from: string, to: string) {
    hoverOrder = moveField(hoverOrder, from, to);
    persist(HOVER_FIELDS_KEY, hoverHidden, hoverOrder);
  }
  /** Body rows, in order. `status` is skipped: it renders in the head next to
   *  the time range (the card's anchor row), so only its toggle is meaningful. */
  const hoverRows = $derived(visibleFields(hoverOrder, hoverHidden).filter((f) => f !== 'status'));

  // ── Configurable event-block lines (per viewer) ───────────────────────────
  // Owner ask 2026-09-25: "some users want to see certain information at the top
  // of event blocks, especially when the event blocks are very small … I want the
  // customer name to be at the very top and completely hide the event time."
  // Same prefs contract as the hover card, its own localStorage key, and the
  // SAME list component in the toolbar kebab.
  let blockHidden = $state<Set<BlockField>>(new Set());
  // svelte-ignore state_referenced_locally
  let blockOrder = $state<BlockField[]>([...blockFieldCatalog]);
  $effect(() => {
    try {
      const raw = localStorage.getItem(BLOCK_FIELDS_KEY);
      const merged = mergeFields(raw ? JSON.parse(raw) : null, blockFieldCatalog);
      blockHidden = merged.hidden;
      blockOrder = merged.order;
    } catch {
      /* per-viewer convenience only — defaults already stand */
    }
  });
  function toggleBlockField(key: string) {
    blockHidden = toggled(blockHidden, key as BlockField);
    persist(BLOCK_FIELDS_KEY, blockHidden, blockOrder);
  }
  function moveBlockField(from: string, to: string) {
    blockOrder = moveField(blockOrder, from, to);
    persist(BLOCK_FIELDS_KEY, blockHidden, blockOrder);
  }
  /** In-flow block lines, in order — `tags` is excluded because its marks are
   *  absolutely positioned in the corner, so the FIRST entry here is genuinely
   *  the block's lead line and gets `.evt-lead`. */
  const blockRows = $derived(visibleFields(blockOrder, blockHidden).filter((f) => f !== 'tags'));
  /** Tag marks keep their corner slot: toggleable, never orderable. */
  const BLOCK_LOCKED = ['tags'];
  /** A hover card always names the visit and its state. */
  const HOVER_LOCKED = ['status', 'title'];
  /** A month chip's single text line: the viewer's first non-time BLOCK field, so
   *  the month cells lead with whatever the week blocks lead with. The time is
   *  always the chip's first element (a month cell has no time axis to place it
   *  on), so hiding `time` in the kebab does not empty the chip. */
  function chipLabel(box: BookingBox): string {
    for (const f of blockRows) {
      if (f === 'service') return box.members.map((mb) => eventTitle(mb.eventTypeId)).join(', ');
      // A booking with no client on file falls through to the service, so a
      // chip is never just a time.
      if (f === 'client' && box.lead.attendeeName) return box.lead.attendeeName;
    }
    return eventTitle(box.lead.eventTypeId);
  }

  const fieldLabel = (f: HoverField): string =>
    (
      ({
        status: m.sched_cal_status,
        title: m.sched_cal_service,
        staff: m.cal_staff,
        client: m.cal_client,
        tags: m.tags_label,
        notes: m.sched_detail_notes,
        chips: m.cal_field_chips,
        actions: m.crm_actions,
      }) as Record<HoverField, () => string>
    )[f]();
  const subFieldLabel = (f: HoverSubField): string =>
    (({ phone: m.sched_book_phone }) as Record<HoverSubField, () => string>)[f]();
  const hoverFieldItems = $derived(
    hoverFieldCatalog.map((f) => ({
      key: f,
      label: fieldLabel(f),
      children: hoverChildren(f).map((c) => ({ key: c, label: subFieldLabel(c) })),
    })),
  );
  const blockFieldItems = $derived(
    blockFieldCatalog.map((f) => ({
      key: f,
      label: (
        {
          time: m.cal_field_time,
          service: m.sched_cal_service,
          client: m.cal_client,
          tags: m.tags_label,
        } as Record<BlockField, () => string>
      )[f](),
    })),
  );

  // ── Event-display menu (owner ask 2026-10-13: "Add an option in the context
  //    menu for configuring the event UI elements … remove the items from the
  //    kebab menu, and move them to a nested menu for the event's context
  //    menu") ───────────────────────────────────────────────────────────────
  //
  // The host owns the event context menu (it also carries charge/split/cancel),
  // but THIS component owns the colour sources and field lists. So the branch
  // is built here and handed over through `bind:this`: the host appends
  // `displayMenu()` to its own entries and offers every pick to `pickDisplay()`
  // before reading it as one of its own.
  //
  // Ids are namespaced `display:<page>:<value>` so a host entry can never
  // collide with one of these.
  const DISPLAY = 'display:';

  /** The "Event display" branch, or `null` when the surface turned every
   *  display control off (`colorPicker` and `fieldsMenu` both false) — a
   *  parent with no children would paint an empty submenu. */
  export function displayMenu(): ContextMenuItem | null {
    const children: ContextMenuItem[] = [];
    if (feat.colorPicker && oncolorby) {
      children.push(
        colourBranch('block', m.cal_color_block(), blockColorBy, PaintBucket),
        colourBranch('sliver', m.cal_color_sliver(), sliverColorBy, Brush),
      );
    }
    if (feat.fieldsMenu) {
      children.push(
        fieldsBranch(
          'blockFields',
          m.cal_block_fields(),
          blockFieldItems,
          blockHidden,
          BLOCK_LOCKED,
          LayoutTemplate,
        ),
        fieldsBranch(
          'cardFields',
          m.cal_card_fields(),
          hoverFieldItems,
          hoverHidden,
          HOVER_LOCKED,
          LayoutList,
        ),
      );
    }
    return children.length
      ? { id: `${DISPLAY}root`, label: m.cal_display_label(), icon: Palette, children }
      : null;
  }

  /** One colour source per row, the active one checked — a radio set. */
  function colourBranch(
    page: string,
    label: string,
    current: string,
    icon: ContextMenuItem['icon'],
  ): ContextMenuItem {
    return {
      id: `${DISPLAY}${page}`,
      label,
      icon,
      children: colorOptions.map((o) => ({
        id: `${DISPLAY}${page}:${o.value}`,
        label: o.label,
        selection: 'radio' as const,
        checked: o.value === current,
      })),
    };
  }

  /** One row per field (sub-fields flattened one level and named "Parent ·
   *  Child", so the menu stays two deep); a locked field shows checked and
   *  disabled rather than vanishing, so its state is still legible. Reordering
   *  is drag-only, so the branch ends with the row that opens the full list. */
  function fieldsBranch(
    page: string,
    label: string,
    items: { key: string; label: string; children?: { key: string; label: string }[] }[],
    hidden: ReadonlySet<string>,
    locked: readonly string[],
    icon: ContextMenuItem['icon'],
  ): ContextMenuItem {
    const rows: ContextMenuItem[] = [];
    for (const f of items) {
      rows.push({
        id: `${DISPLAY}${page}:${f.key}`,
        label: f.label,
        selection: 'checkbox' as const,
        checked: !hidden.has(f.key),
        disabled: locked.includes(f.key),
      });
      for (const c of f.children ?? [])
        rows.push({
          id: `${DISPLAY}${page}:${c.key}`,
          label: `${f.label} · ${c.label}`,
          selection: 'checkbox' as const,
          checked: !hidden.has(c.key),
          disabled: locked.includes(c.key),
        });
    }
    rows.push({
      id: `${DISPLAY}${page}:__reorder`,
      label: m.cal_fields_reorder(),
      icon: ArrowUpDown,
    });
    return { id: `${DISPLAY}${page}`, label, icon, children: rows };
  }

  /**
   * Applies a pick from that branch. Returns `'closed'` when the host should
   * dismiss its menu, `'open'` when it should stay (a field toggle — the
   * operator is usually flipping several), and `false` when the id is not ours
   * at all, so the host falls through to its own entries.
   */
  export function pickDisplay(id: string): 'open' | 'closed' | false {
    if (!id.startsWith(DISPLAY)) return false;
    const [page, value] = id.slice(DISPLAY.length).split(':');
    if (value === undefined) return 'open';
    if (page === 'block') {
      oncolorby?.({ block: colorSourceOf(value), sliver: sliverColorBy });
      return 'closed';
    }
    if (page === 'sliver') {
      oncolorby?.({ block: blockColorBy, sliver: colorSourceOf(value) });
      return 'closed';
    }
    const fields = page === 'blockFields';
    if (value === '__reorder') {
      // Drag-reorder lives in `FieldsList`, which is a control, not a menu row:
      // send the operator to the kebab page that already hosts it.
      kebabPage = fields ? 'blockFields' : 'cardFields';
      kebabOpen = true;
      return 'closed';
    }
    if (fields) toggleBlockField(value);
    else toggleHoverField(value);
    return 'open';
  }

  const DAY_START = $derived(startHour * 60);
  /** The track renders `endHour`'s full row, so the window closes an hour later. */
  const DAY_END = $derived((endHour + 1) * 60);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const minLabel = (min: number) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;

  /** Pointer y over a track → snapped minutes inside the rendered window.
   *  The arithmetic itself is pure (`./now-line.ts`) and shared with the create
   *  affordance, so hover, click and drop can never snap differently. */
  function snappedMinutes(clientY: number, track: HTMLElement): number {
    const rect = track.getBoundingClientRect();
    return snapTrackMinutes(clientY - rect.top, startHour, endHour, hourPx, snapMin);
  }
  /** Double-click on the grid → a snapped `HH:MM` inside the rendered window. */
  function slotAt(event: MouseEvent, column: Column) {
    const min = snappedMinutes(event.clientY, event.currentTarget as HTMLElement);
    onslot?.(column.day, minLabel(min), column.resourceId);
  }

  // ── Click-and-drag creation (owner 2026-09-26: "Simply clicking the cal wont
  // trigger the new event tray. It should be: click and drag OR double click.
  // The specific time indicator should only spawn while the user is DRAGGING.")
  // A press arms it; the ghost appears once the pointer has moved a few px, spans
  // press→pointer snapped both ends, and release opens the form on the span's
  // start. A plain click never armed past the threshold, so it does nothing.
  const CREATE_DRAG_PX = 4;
  let createDrag = $state<{
    colKey: string;
    pressY: number;
    startMin: number;
    curMin: number;
    active: boolean;
  } | null>(null);
  /** The span the ghost shows and the release books: at least one snap step. */
  const createSpan = $derived.by(() => {
    const d = createDrag;
    if (!d?.active) return null;
    const start = Math.min(d.startMin, d.curMin);
    const end = Math.max(start + snapMin, Math.max(d.startMin, d.curMin));
    return { colKey: d.colKey, start, end };
  });
  // Gesture bookkeeping shared by mouse and touch, read by the edge-scroll loop;
  // plain variables because nothing renders from them.
  let gesturePointer = -1;
  let lastPtr = { x: 0, y: 0 };
  let gestureScroll = { top: 0 };
  let createEl: HTMLElement | null = null;
  const scrollDelta = () => (scrollEl ? scrollEl.scrollTop - gestureScroll.top : 0);
  function markGesture(pointerId: number, x: number, y: number) {
    gesturePointer = pointerId;
    lastPtr = { x, y };
    gestureScroll = { top: scrollEl?.scrollTop ?? 0 };
  }
  /** Drop whatever gesture state a previous press left behind. */
  function resetGesture() {
    drag = null;
    createDrag = null;
    createEl = null;
    onHoldEnd();
  }
  /** Mouse only: touch and pen start through the long-press (`onHold`). */
  function beginCreate(event: PointerEvent, col: Column) {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    resetGesture(); // a lost pointerup (unmounted layer, lost capture) must not block this press
    startCreate(
      event.currentTarget as HTMLElement,
      event.pointerId,
      event.clientX,
      event.clientY,
      col,
    );
  }
  function startCreate(
    el: HTMLElement,
    pointerId: number,
    clientX: number,
    clientY: number,
    col: Column,
  ) {
    if (drag || createDrag) return;
    el.setPointerCapture(pointerId);
    markGesture(pointerId, clientX, clientY);
    createEl = el;
    const min = snappedMinutes(clientY, el);
    createDrag = {
      colKey: col.key,
      pressY: clientY,
      startMin: min,
      curMin: min,
      active: false,
    };
  }
  function moveCreate(event: PointerEvent) {
    if (event.pointerId !== gesturePointer) return;
    lastPtr = { x: event.clientX, y: event.clientY };
    updateCreate(event.clientY, event.currentTarget as HTMLElement);
  }
  function updateCreate(clientY: number, el: HTMLElement) {
    const d = createDrag;
    if (!d) return;
    const active = d.active || Math.abs(clientY - d.pressY + scrollDelta()) >= CREATE_DRAG_PX;
    createDrag = { ...d, active, curMin: snappedMinutes(clientY, el) };
  }
  function endCreate(event: PointerEvent, col: Column) {
    if (event.pointerId !== gesturePointer) return;
    const span = createSpan;
    createDrag = null;
    createEl = null;
    onHoldEnd();
    if (span) onslot?.(col.day, minLabel(span.start), col.resourceId);
  }

  // ── External drop (HTML5 DnD from a tray) ── the hint line follows the
  // snapped slot; the handlers only engage for our own dataTransfer type.
  // TODO(handoff): `ondragover`/`ondrop` live on `.track`, an ANCESTOR of the
  // full-area `.slot-layer-track` Button rendered inside it (empty-space
  // create affordance) — a real pointer's dragover/drop target is that
  // overlay, not `.track` itself. By the DOM spec this still reaches these
  // handlers via bubbling (neither the overlay nor `Button` calls
  // stopPropagation), so this SHOULD be sound, but it is unverified: mounting
  // this component in happy-dom to dispatch a real drop hung indefinitely and
  // had to be killed (no component-test harness exists for BookingCalendar —
  // see the identical gap flagged in `merge-target.test.ts`). Verify with a
  // real-browser/e2e drag before trusting this further if the owner reports
  // a drop still landing on `onslot` instead of `ondropexternal`. Ledger:
  // proposals/2026-10-10-hub-booking-calendar-drop-dom-unverified.md.
  let dropHint = $state<{ colKey: string; top: number; label: string } | null>(null);
  function onTrackDragOver(e: DragEvent, col: Column) {
    if (!ondropexternal || !e.dataTransfer?.types.includes(CALENDAR_DROP_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const min = snappedMinutes(e.clientY, e.currentTarget as HTMLElement);
    dropHint = {
      colKey: col.key,
      top: ((min - DAY_START) / 60) * hourPx,
      label: minLabel(min),
    };
  }
  function onTrackDrop(e: DragEvent, col: Column) {
    const payload = e.dataTransfer?.getData(CALENDAR_DROP_MIME);
    dropHint = null;
    if (!ondropexternal || !payload) return;
    e.preventDefault();
    const min = snappedMinutes(e.clientY, e.currentTarget as HTMLElement);
    void ondropexternal(payload, col.day, minLabel(min), col.resourceId);
  }

  /** Off-hours bands (px) for a column: before the earliest open and after the
   *  latest close of the resources the column stands for. */
  function offHours(col: Column): { top: number; height: number }[] {
    if (!feat.offHours || !hours) return [];
    const weekday = dateKeyWeekday(col.day);
    if (weekday === null) return [];
    // Only resources WITH a schedule take part: a machine with no hours at all
    // is "unknown", not "closed", and must not shade its column (or the envelope).
    const ids = (col.resourceId ? [col.resourceId] : resources.map((r) => r.id)).filter(
      (id) => hours[id],
    );
    if (ids.length === 0) return [];
    let open = Infinity;
    let close = -Infinity;
    for (const id of ids) {
      const h = hours[id]?.[weekday];
      if (!h) continue;
      open = Math.min(open, h[0]);
      close = Math.max(close, h[1]);
    }
    const bands: [number, number][] = [];
    if (open === Infinity) bands.push([DAY_START, DAY_END]);
    else {
      if (open > DAY_START) bands.push([DAY_START, Math.min(open, DAY_END)]);
      if (close < DAY_END) bands.push([Math.max(close, DAY_START), DAY_END]);
    }
    return bands
      .filter(([a, b]) => b > a)
      .map(([a, b]) => ({
        top: ((a - DAY_START) / 60) * hourPx,
        height: ((b - a) / 60) * hourPx,
      }));
  }

  // ── Agenda closures (spec 147) ─────────────────────────────────────────────
  const reopening = createOptimistic<boolean>();
  const shownClosures = $derived(
    closures.filter(
      (c) => !reopening.get(c.id, false) && !reopening.get(`group:${c.groupId}`, false),
    ),
  );
  /** Closures touching a local day (a closure is one local day, so by its start). */
  const closuresOn = (day: string) => shownClosures.filter((c) => dayOf(c.start) === day);
  /** Closed bands (px) for a column, clipped to the visible hours. */
  function closureBands(col: Column): { c: CalendarClosure; top: number; height: number }[] {
    return closuresOn(col.day).flatMap((c) => {
      const a = Math.max(minutesOf(c.start), DAY_START);
      const b = Math.min(dayOf(c.end) === col.day ? minutesOf(c.end) : 24 * 60, DAY_END);
      return b > a
        ? [{ c, top: ((a - DAY_START) / 60) * hourPx, height: ((b - a) / 60) * hourPx }]
        : [];
    });
  }
  /** Free times of a column. Each is as tall as the step to the next one, so an hour-long service
   *  offered every 15 minutes reads as four targets and not as four overlapping hours. */
  function slotBands(col: Column): { start: string; time: string; top: number; height: number }[] {
    const own = openSlots.filter((slot) => dayOf(slot.start) === col.day);
    return own.flatMap((slot, i) => {
      const a = minutesOf(slot.start);
      const next = own[i + 1] ? minutesOf(own[i + 1].start) : Infinity;
      const b = Math.min(
        next,
        a + (Date.parse(slot.end) - Date.parse(slot.start)) / 60_000,
        DAY_END,
      );
      return a >= DAY_START && b > a
        ? [
            {
              start: slot.start,
              time: hhmm(slot.start),
              top: ((a - DAY_START) / 60) * hourPx,
              height: ((b - a) / 60) * hourPx,
            },
          ]
        : [];
    });
  }
  /** The picked time in a column, or null. */
  function pickedBand(col: Column): { top: number; height: number } | null {
    if (!pickedSlot || dayOf(pickedSlot.start) !== col.day) return null;
    const a = Math.max(minutesOf(pickedSlot.start), DAY_START);
    const b = Math.min(
      a + (Date.parse(pickedSlot.end) - Date.parse(pickedSlot.start)) / 60_000,
      DAY_END,
    );
    return b > a ? { top: ((a - DAY_START) / 60) * hourPx, height: ((b - a) / 60) * hourPx } : null;
  }
  const closureSpan = (c: CalendarClosure) =>
    `${hhmm(c.start)} – ${dayOf(c.end) === dayOf(c.start) ? hhmm(c.end) : '24:00'}`;
  const closureName = (c: CalendarClosure) =>
    m.cal_closure_name({ span: closureSpan(c), reason: c.reason });
  let closureOpen = $state<CalendarClosure | null>(null);
  async function reopen(c: CalendarClosure, group: boolean) {
    closureOpen = null;
    if (!onreopen) return;
    await reopening.run(group ? `group:${c.groupId}` : c.id, true, () => onreopen(c, { group }));
  }

  // ── Drag to move / resize ── pointer events on the box itself; the window
  // listeners below only run while a drag is in flight. A 4px dead zone keeps
  // plain clicks (open) from registering as a zero-length move.
  type DragMode = 'move' | 'resize';
  let temporalError = $state<string | null>(null);
  let drag = $state<{
    /** The BOX being dragged (a merged visit moves as one piece). */
    boxKey: string;
    mode: DragMode;
    x0: number;
    y0: number;
    /** The column the box came FROM (`colKey` below tracks where it is heading). */
    fromKey: string;
    colKey: string;
    /** Subcolumn under the pointer (only moves while `dropReclassifies`). */
    sub: number;
    axisMode: AxisMode;
    /** On a view-only axis: the foreign lane under the pointer, refusing the
     *  drag (`sub` stays on the source lane — what the drop will commit). */
    refusedLane: number | null;
    startMin: number;
    endMin: number;
    active: boolean;
    dMin: number;
    timeZone: string;
    mutationScope: string;
  } | null>(null);
  // Phone ⇄ desktop flip (rotation, window resize): a half-made drag or create
  // belongs to the toolbar/grid that no longer exists, and an open sheet would
  // outlive its trigger.
  $effect(() => {
    void compact;
    untrack(() => {
      drag = null;
      createDrag = null;
      onHoldEnd();
      viewSheetOpen = false;
      summaryOpen = false;
      pickerOpen = false;
      kebabOpen = false;
    });
  });
  let colsEl = $state<HTMLElement | null>(null);
  let colRects: { key: string; left: number; right: number; inv: boolean }[] = [];
  /** Which subcolumn the pointer is over inside a column (the scheduled region
   *  only: `inv` columns give their left half to invoices). */
  function subAt(x: number, r: { left: number; right: number; inv: boolean }): number {
    const w = r.right - r.left;
    const sx = r.inv ? w / 2 : 0;
    const sw = r.inv ? w / 2 : w;
    return Math.max(
      0,
      Math.min(subs.length - 1, Math.floor(((x - r.left - sx) / sw) * subs.length)),
    );
  }
  /** Set for one tick after a drag commit so the box's click doesn't open it. */
  let suppressClick = false;

  /** Re-read every column's rect: at drag start, and again once an edge step has settled. */
  function measureCols() {
    colRects = columns.map((c, i) => {
      const r = (colsEl?.children[i] as HTMLElement | undefined)?.getBoundingClientRect();
      return { key: c.key, left: r?.left ?? 0, right: r?.right ?? 0, inv: c.invoices !== null };
    });
  }
  /** Mouse only: touch and pen start through the long-press (`onHold`). */
  function beginDrag(e: PointerEvent, b: Placed, col: Column, mode: DragMode) {
    if (e.pointerType !== 'mouse' || !onmove || e.button !== 0) return;
    e.stopPropagation();
    resetGesture();
    startDrag(e.pointerId, e.clientX, e.clientY, b, col, mode);
  }
  function startDrag(
    pointerId: number,
    clientX: number,
    clientY: number,
    b: Placed,
    col: Column,
    mode: DragMode,
  ) {
    if (!onmove || drag || createDrag) return;
    temporalError = null;
    markGesture(pointerId, clientX, clientY);
    measureCols();
    drag = {
      boxKey: b.key,
      mode,
      x0: clientX,
      y0: clientY,
      fromKey: col.key,
      colKey: col.key,
      sub: b.sub,
      axisMode,
      refusedLane: null,
      startMin: minutesOf(b.start),
      endMin: Math.max(minutesOf(b.start) + snapMin, minutesOf(b.end)),
      active: false,
      dMin: 0,
      timeZone,
      mutationScope,
    };
  }
  function onDragMove(e: PointerEvent) {
    if (!drag || e.pointerId !== gesturePointer) return;
    lastPtr = { x: e.clientX, y: e.clientY };
    applyDrag(e.clientX, e.clientY);
  }
  /** The drag at pointer (x, y) — also called by the edge-scroll loop, since a
   *  held finger fires no pointermove while the grid scrolls under it. */
  function applyDrag(x: number, y: number) {
    if (!drag) return;
    const dx = x - drag.x0;
    const dy = y - drag.y0 + scrollDelta();
    if (!drag.active && Math.hypot(dx, dy) < 4) return;
    drag.active = true;
    drag.dMin = Math.round(((dy / hourPx) * 60) / snapMin) * snapMin;
    if (drag.mode === 'move') {
      const hit = colRects.find((r) => x >= r.left && x < r.right);
      if (hit) {
        drag.colKey = hit.key;
        const lane = subAt(x, hit);
        if (dropReclassifies) drag.sub = lane;
        // View-only axis: the pointer may hover a foreign lane but the drag never
        // follows it — the lane is marked as refusing, the ghost stays home.
        else drag.refusedLane = drag.axisMode === 'view-only' && lane !== drag.sub ? lane : null;
      }
    }
  }
  function onDragCancel(e: PointerEvent) {
    if (e.pointerId !== gesturePointer) return;
    drag = null;
    onHoldEnd();
  }

  // ── Edge scrolling (mouse and touch) ── while a drag or create is held, the
  // grid scrolls under a pointer parked near its edge and the ghost follows.
  const EDGE_PX = 48;
  const EDGE_STEP_PX = 14;
  const COL_EDGE_PX = 32;
  const COL_DWELL_MS = 600;
  function reapply() {
    if (drag) applyDrag(lastPtr.x, lastPtr.y);
    else if (createDrag && createEl) updateCreate(lastPtr.y, createEl);
  }
  /** Resolves once `el` has stopped scrolling: `scrollend` where it exists, else
   *  a quiet period (the same fallback `onScroll` uses). */
  function scrollSettled(el: HTMLElement): Promise<void> {
    return new Promise((resolve) => {
      let t: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(t);
        el.removeEventListener('scroll', bump);
        el.removeEventListener('scrollend', done);
        resolve();
      };
      const bump = () => {
        clearTimeout(t);
        t = setTimeout(done, 120);
      };
      el.addEventListener('scroll', bump);
      if (HAS_SCROLLEND) el.addEventListener('scrollend', done);
      // A scroll that was already at its target fires neither event.
      t = setTimeout(done, 400);
    });
  }
  /** Scroll the week runway exactly one column towards `dir`, then re-measure. */
  async function stepColumn(el: HTMLElement, dir: 1 | -1) {
    const d = drag;
    const src = d && columns.find((c) => c.key === d.fromKey);
    if (!src || !(colW > 0)) return;
    const srcIdx = dayIndex(runwayStart, src.day);
    const next = Math.round(el.scrollLeft / colW) + dir;
    // The rendered window follows the settled scroll: stop before the source
    // column would fall out of it (it must not unmount mid-drag).
    if (
      next < 0 ||
      next > RUNWAY_DAYS - visibleCount ||
      next > srcIdx + RENDER_PAD ||
      next < srcIdx - visibleCount + 1 - RENDER_PAD
    )
      return;
    el.scrollTo({ left: next * colW, behavior: 'smooth' });
    await scrollSettled(el);
    if (!drag) return;
    await tick();
    measureCols();
    reapply();
  }
  function runEdgeScroll(): () => void {
    let frame = 0;
    let side = 0;
    let since = 0;
    let stepping = false;
    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      const el = scrollEl;
      if (!el || stepping) return;
      const r = el.getBoundingClientRect();
      const up = r.top + EDGE_PX - lastPtr.y;
      const down = lastPtr.y - (r.bottom - EDGE_PX);
      const depth = up > 0 ? -up : down > 0 ? down : 0;
      if (depth) {
        const before = el.scrollTop;
        el.scrollTop =
          before +
          Math.sign(depth) * Math.ceil(Math.min(1, Math.abs(depth) / EDGE_PX) * EDGE_STEP_PX);
        if (el.scrollTop !== before) reapply();
      }
      // Sideways: the week runway only, and only a MOVE (a create stays in its column).
      const dir =
        runway && drag?.mode === 'move'
          ? lastPtr.x < r.left + COL_EDGE_PX
            ? -1
            : lastPtr.x > r.right - COL_EDGE_PX
              ? 1
              : 0
          : 0;
      if (!dir) {
        side = 0;
        return;
      }
      if (dir !== side) {
        side = dir;
        since = now;
        return;
      }
      if (now - since < COL_DWELL_MS) return;
      side = 0;
      stepping = true;
      void stepColumn(el, dir).finally(() => (stepping = false));
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }
  // Only a gesture past its dead zone scrolls: a press held near an edge must stay a click.
  const gestureActive = $derived(!!drag?.active || !!createDrag?.active);
  $effect(() => {
    if (!gestureActive) return;
    return untrack(runEdgeScroll);
  });

  // ── Touch ── a press-and-hold LIFTS a block (move) or starts a span on empty
  // grid (create); a plain swipe scrolls. Mouse never comes through here.
  let lastPointerType = '';
  const isTouchLike = () => lastPointerType === 'touch' || lastPointerType === 'pen';
  let touchHeld = false;
  let heldEl: HTMLElement | null = null;
  function onHold(d: LongpressDetail) {
    if (!(d.target instanceof Element)) return;
    const evt = d.target.closest<HTMLElement>('.evt[data-box-key]');
    const track = evt ? null : d.target.closest<HTMLElement>('.slot-layer-track[data-col-key]');
    const el = evt ?? track;
    const col = columns.find((c) => c.key === el?.dataset.colKey);
    if (!el || !col) return;
    resetGesture(); // a new hold is a new gesture
    try {
      if (evt) {
        const box = col.events.find((x) => x.key === evt.dataset.boxKey);
        if (!box) return;
        startDrag(d.pointerId, d.x, d.y, box, col, 'move');
        if (drag) evt.setPointerCapture(d.pointerId);
      } else if (feat.createDrag) {
        startCreate(el, d.pointerId, d.x, d.y, col);
      }
    } catch {
      // The pointer is already gone (released between the timer and here).
      drag = null;
      createDrag = null;
      return;
    }
    if (!drag && !createDrag) return;
    touchHeld = true;
    heldEl = el;
    el.setAttribute('data-held', '');
  }
  function onHoldEnd() {
    touchHeld = false;
    heldEl?.removeAttribute('data-held');
    heldEl = null;
  }
  // ONE permanent non-passive listener (a browser only honours preventDefault on
  // a touchmove listener that existed before the gesture began): it blocks the
  // scroll only while a hold is lifted.
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    const block = (e: TouchEvent) => {
      if (touchHeld && e.cancelable) e.preventDefault();
    };
    // A long press must lift the block, never open the browser's own menu.
    const noMenu = (e: Event) => isTouchLike() && e.preventDefault();
    el.addEventListener('touchmove', block, { passive: false });
    el.addEventListener('contextmenu', noMenu);
    return () => {
      el.removeEventListener('touchmove', block);
      el.removeEventListener('contextmenu', noMenu);
    };
  });
  /** Touch card: pressing one of the host's action buttons hands over to the
   *  host's own dialog, so the sheet closes behind it. */
  function closeSheetOnPress(node: HTMLElement, on: boolean) {
    const close = () => {
      if (on) summaryOpen = false;
    };
    node.addEventListener('click', close);
    return { destroy: () => node.removeEventListener('click', close) };
  }

  /** Where the dragged box would land — rendered as a ghost in the target column. */
  const ghost = $derived.by(() => {
    if (!drag?.active) return null;
    // The result lands ON the snap grid (not just a snapped delta), so a
    // booking created off-grid straightens out the first time it is moved.
    const snap = (min: number) => Math.round(min / snapMin) * snapMin;
    let s = drag.startMin;
    let en = drag.endMin;
    if (drag.mode === 'move') {
      const len = en - s;
      s = Math.max(DAY_START, Math.min(DAY_END - len, snap(s + drag.dMin)));
      en = s + len;
    } else {
      en = Math.max(s + snapMin, Math.min(DAY_END, snap(en + drag.dMin)));
    }
    // The ghost follows the pointer's subcolumn when the drop will reclassify
    // (custom column / staff); otherwise it keeps the box's own, to say so.
    const { fromKey, boxKey } = drag;
    const src = columns.find((c) => c.key === fromKey)?.events.find((b) => b.key === boxKey);
    const reclass = dropReclassifies && drag.mode === 'move';
    return {
      boxKey: drag.boxKey,
      colKey: drag.colKey,
      startMin: s,
      endMin: en,
      top: ((s - DAY_START) / 60) * hourPx,
      height: Math.max(blockMinPx, ((en - s) / 60) * hourPx),
      sub: reclass ? drag.sub : (src?.sub ?? 0),
      subs: src?.subs ?? 1,
    };
  });

  /**
   * The visit the in-flight drag would MERGE into, or `null` — derived from
   * `drag`/`ghost` alone, no extra state.
   *
   * ONE value drives the drag-over outline, the ghost's "Merge into visit"
   * label and the drop that opens the merge dialog, so what the operator is
   * promised mid-drag is exactly what the drop commits (owner ask 2026-09-25:
   * clear feedback WHILE dragging over a compatible event).
   */
  const mergeTarget = $derived.by(() => {
    const d = drag;
    const g = ghost;
    // `features.merge:false` ⇒ there is never a target, which is the whole
    // switch: the outline, the ghost's label and the drop's dialog all read
    // this ONE value, so a drop becomes a plain move.
    if (!feat.merge || !d || !g || d.mode !== 'move') return null;
    const target = columns.find((c) => c.key === g.colKey);
    // Same `fromKey` rule as `onDragEnd`: day view renders one booking in two
    // columns, so the box must come from the column the drag STARTED in.
    const box = columns.find((c) => c.key === d.fromKey)?.events.find((x) => x.key === d.boxKey);
    if (!target || !box) return null;
    const resourceId = target.resourceId ?? box.lead.resourceId;
    const onto = mergeTargetBox({
      boxes: target.events,
      dragged: box,
      startMin: g.startMin,
      endMin: g.endMin,
      resourceId,
      minutesOf,
    });
    return onto ? { colKey: target.key, box, onto, resourceId } : null;
  });

  async function moveWithClosureConfirmation(
    id: string,
    next: { start: string; end: string; resourceId: string },
    opts: MoveOpts | undefined,
    scope: { mutationScope: string; timeZone: string },
    beforeWarning?: () => void,
  ) {
    while (scope.mutationScope === mutationScope && scope.timeZone === timeZone) {
      const result = await onmove?.(id, next, opts);
      if (!result?.closures?.length) return { result, opts };
      beforeWarning?.();
      if (result.closures.every(({ id }) => opts?.confirmedClosureIds?.includes(id))) {
        temporalError = m.sched_write_failed();
        return;
      }
      if (scope.mutationScope !== mutationScope || scope.timeZone !== timeZone) break;
      if (!(await closureDialog.ask(result.closures))) return;
      opts = { ...opts, confirmedClosureIds: result.closures.map(({ id }) => id) };
    }
    temporalError = m.cal_gesture_scope_changed();
  }

  async function onDragEnd(e: PointerEvent) {
    if (e.pointerId !== gesturePointer) return;
    onHoldEnd();
    const d = drag;
    const g = ghost;
    // Read BEFORE `drag` is cleared — it is the same derived value the outline
    // and the ghost label were showing a frame ago.
    const mt = mergeTarget;
    drag = null;
    if (!d || !g) return;
    if (d.timeZone !== timeZone || d.mutationScope !== mutationScope) {
      temporalError = m.cal_gesture_scope_changed();
      return;
    }
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
    const target = columns.find((c) => c.key === g.colKey);
    // The box is read from the column the drag STARTED in (`fromKey`, not the
    // moving `colKey`): day view renders the same booking twice (aggregate +
    // its resource column) and the two columns can group it differently, so a
    // global lookup could grab the other column's box.
    const box = columns.find((c) => c.key === d.fromKey)?.events.find((x) => x.key === d.boxKey);
    if (!target || !box) return;
    const resolved = resolveCalendarMutation({
      mode: d.mode,
      date: target.day,
      startMinutes: g.startMin,
      endMinutes: g.endMin,
      timeZone: d.timeZone,
      sourceStart: box.start,
      sourceEnd: box.end,
    });
    if (!resolved.ok) {
      temporalError =
        resolved.kind === 'nonexistent' ? m.cal_time_nonexistent() : m.cal_time_invalid();
      return;
    }
    temporalError = null;
    let resourceId = target.resourceId ?? box.lead.resourceId;
    // Dropped into ANOTHER subcolumn of a writable source → that is the new
    // value. Staff rides on the move itself; a custom column rides on the SAME
    // command (HC-011): the server commits lane and time in one transaction or
    // refuses both, so a member can never land in the new lane at the old time
    // (or the reverse). The store's `editable` is only a hint — the server is
    // the authority and answers a refused record explicitly.
    const reclass = dropReclassifies && d.mode === 'move' && d.sub !== box.sub ? subs[d.sub] : null;
    if (reclass && subBy === 'staff' && reclass.id) resourceId = reclass.id;
    const ids = box.members.map((mb) => mb.id);
    // One lane value per EVENT, stored on the lead (owner 2026-10-10): the
    // board writes the lead and every lane reads the lead, so writing each
    // member would store values nothing reads.
    const properties =
      reclass && subProp ? cv.writes(subProp, [box.lead.id], reclass.id) : undefined;
    const next = { start: resolved.start, end: resolved.end, resourceId };

    // Dropped ON another event for the SAME client and chair → offer to merge the
    // two into one visit instead of stacking them (owner ask 2026-09-25). The
    // predicate is `mergeTarget`, the very value the outline was drawn from.
    if (mt && mt.box.key === box.key) {
      askMerge(box, mt.onto, g, resourceId, next);
      return;
    }

    // ONE call, whatever the box is. A container visit is a shared WINDOW since
    // PR 370, so its move and its resize are both "put the window here" — the same
    // `{start,end}` a single booking gets, routed to `moveGroup` (`group: true`)
    // so every member lands in one transaction behind one conflict check. The
    // old N-PATCH loop is what made a resize fail ("end must be after start",
    // it patched the last member only) and a move flicker.
    const visit = box.members.length > 1;
    // Nothing to commit when the box lands exactly where it already is (and in
    // the lane it already had). Legacy PR 369 members still carry distinct
    // windows, so this is false for them and the first move normalises the group.
    if (
      !properties &&
      box.members.every(
        (mb) => mb.start === next.start && mb.end === next.end && mb.resourceId === resourceId,
      )
    )
      return;
    let opts: MoveOpts | undefined =
      visit || properties
        ? { ...(visit ? { group: true } : {}), ...(properties ? { properties } : {}) }
        : undefined;
    // Paint the result before the round trip: every member of the box, since the
    // whole window moves — and its lane, when the drop reclassifies.
    optimistic = { ...optimistic, ...Object.fromEntries(ids.map((id) => [id, next])) };
    if (properties)
      optimisticLane = {
        ...optimisticLane,
        ...Object.fromEntries(properties.map((p) => [p.recordId, p.value])),
      };
    let res: void | MoveResult = undefined;
    try {
      const moved = await moveWithClosureConfirmation(box.lead.id, next, opts, d, () =>
        clearOptimistic(ids),
      );
      res = moved?.result;
      opts = moved?.opts;
      // Landed or failed, the fresh `bookings` are already in the prop by now
      // (the route awaits its refresh before returning) and the lane is re-read
      // from server truth; one more tick lets the grid paint them under the
      // overlay before it goes, so nothing flickers.
      if (properties) await cv.refetch(ids).catch(() => {});
      await tick();
    } catch {
      // The request itself threw (network drop): snap back and say so.
      temporalError = m.sched_move_failed();
    } finally {
      clearOptimistic(ids);
    }
    if (res?.conflicts?.length) {
      if (d.timeZone !== timeZone || d.mutationScope !== mutationScope) {
        temporalError = m.cal_gesture_scope_changed();
        return;
      }
      // Refused: the box is back in its old slot behind the dialog. When the one
      // thing it clashes with is a box it could MERGE into (a buffer clash — an
      // intersection is already `mergeTarget`), that dialog is the merge ask,
      // not the overlap one: the overlap is exactly what the merge resolves
      // (owner ask 2026-09-26).
      const onto =
        feat.merge && !visit && res.conflicts.length === 1
          ? target.events.find(
              (o) =>
                o.members.some((mb) => mb.id === res.conflicts![0].id) &&
                o.lead.resourceId === resourceId &&
                canMergeBookings(box.lead, o.lead),
            )
          : undefined;
      if (onto) askMerge(box, onto, g, resourceId, next);
      else
        conflictAsk = {
          id: box.lead.id,
          next,
          conflicts: res.conflicts,
          opts,
          scope: { mutationScope: d.mutationScope, timeZone: d.timeZone },
        };
    }
  }
  /** Open the merge confirmation for dropping `box` (a single booking) onto the
   *  visit `onto`; `g` is where the drop landed. */
  function askMerge(
    box: Placed,
    onto: Placed,
    g: { startMin: number; endMin: number },
    resourceId: string,
    next: { start: string; end: string; resourceId: string },
  ) {
    mergeAsk = {
      id: box.lead.id,
      withId: onto.lead.id,
      service: eventTitle(box.lead.eventTypeId),
      client: box.lead.attendeeName ?? '—',
      minutes: g.endMin - g.startMin,
      services: onto.members.map((mb) => eventTitle(mb.eventTypeId)).join(' + '),
      start: hhmm(onto.start),
      end: hhmm(onto.end),
      newEnd: minLabel(minutesOf(onto.end) + (g.endMin - g.startMin)),
      next: { ...next, resourceId },
      scope: { mutationScope, timeZone },
    };
  }
  /** Retire overlay entries (time AND lane) once their round trip is over. */
  function clearOptimistic(ids: string[]) {
    const rest = { ...optimistic };
    const lanes = { ...optimisticLane };
    for (const id of ids) {
      delete rest[id];
      delete lanes[id];
    }
    optimistic = rest;
    optimisticLane = lanes;
  }
  /** Tap summary: the booking whose card the bottom sheet shows. */
  let summary = $state<{ id: string; box: BookingBox } | null>(null);
  let summaryOpen = $state(false);
  function openBox(id: string, box?: BookingBox) {
    if (suppressClick) return;
    onselect?.(id);
    if (box && feat.tapSummary && isTouchLike()) {
      summary = { id, box };
      summaryOpen = true;
      return;
    }
    onopen(id);
  }
  /** A sheet button: close first, then hand the host the booking. */
  function summaryGo(opts?: { reschedule: true }) {
    const id = summary?.id;
    summaryOpen = false;
    if (!id) return;
    if (opts) onopen(id, opts);
    else onopen(id);
  }

  /** Right-click on an event block: hand the host the box and the pointer.
   *  The native menu is only suppressed when a host actually offers one. */
  function boxContextMenu(e: MouseEvent, box: BookingBox) {
    // A long press must lift the block, not open a menu over the drag.
    if (isTouchLike()) {
      e.preventDefault();
      return;
    }
    if (!oncontextmenu) return;
    e.preventDefault();
    e.stopPropagation();
    oncontextmenu(box, { x: e.clientX, y: e.clientY });
  }

  /** Keyboard parity: Shift+F10 and the dedicated Menu key are what a native
   *  context menu answers to, anchored at the focused block's own corner. */
  function boxMenuKey(e: KeyboardEvent, box: BookingBox) {
    if (!oncontextmenu) return;
    if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    oncontextmenu(box, { x: Math.round(r.left), y: Math.round(r.top) });
  }

  /** Which header labels are actually cut off (HC-023), by column key (and
   *  `col/sub` for lane heads) — the only ones whose Tooltip is enabled. */
  let truncated = $state<Record<string, boolean>>({});
  const setTruncated = (key: string, t: boolean) => {
    if (!!truncated[key] !== t) truncated[key] = t;
  };

  /** A member's own minutes inside the visit — the caption both the card list
   *  and the floating block lead with. */
  const memberMinutes = (mb: CalendarBooking): number =>
    mb.groupLength ?? minutesOf(mb.end) - minutesOf(mb.start);
  /** Tag marks on a box: the union over its procedures (dedup by origin+id). */
  function boxTags(box: BookingBox): CalendarBookingTag[] {
    if (box.members.length === 1) return box.lead.tags ?? [];
    const seen = new Set<string>();
    const out: CalendarBookingTag[] = [];
    for (const mb of box.members) {
      for (const t of mb.tags ?? []) {
        const key = t.origin + t.id;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
      }
    }
    return out;
  }
  let mergeAsk = $state<{
    id: string;
    withId: string;
    service: string;
    /** The dragged booking's own length — how much the visit grows by. */
    minutes: number;
    client: string;
    /** What the visit already holds, and its span before / after the merge. */
    services: string;
    start: string;
    end: string;
    newEnd: string;
    next: { start: string; end: string; resourceId: string };
    scope: { mutationScope: string; timeZone: string };
  } | null>(null);
  /** The merge confirmation also covers overlaps with a third booking. An
   *  agenda closure asks separately with the closure dates and reasons. */
  async function commitMerge() {
    const ask = mergeAsk;
    if (!ask) return;
    if (ask.scope.mutationScope !== mutationScope || ask.scope.timeZone !== timeZone) {
      temporalError = m.cal_gesture_scope_changed();
      mergeAsk = null;
      return;
    }
    await moveWithClosureConfirmation(
      ask.id,
      ask.next,
      { mergeWith: ask.withId, overrideConflicts: true },
      ask.scope,
      () => {
        mergeAsk = null;
      },
    );
  }

  // ── Reschedule conflict (owner ask 2026-09-25) ────────────────────────────
  // The check itself is justified (the chair is already booked, buffers
  // included), so the fix is telling the operator WHAT it clashes with and
  // offering the three real answers — never a toast with a raw ISO range.
  // Nothing has to be reverted for "Pick another time": boxes render from the
  // server's list, so a refused move never left its old slot.
  // `opts` is remembered because "Move anyway" must re-send the SAME operation:
  // a container move re-sends `{ group: true }`. Retrying a container as N plain
  // reschedules would quietly commit something else than what was refused.
  let conflictAsk = $state<{
    id: string;
    next: { start: string; end: string; resourceId: string };
    conflicts: MoveConflict[];
    opts?: MoveOpts;
    scope: { mutationScope: string; timeZone: string };
  } | null>(null);
  const conflictLines = $derived(
    (conflictAsk?.conflicts ?? []).map((c) => {
      const b = bookings.find((x) => x.id === c.id);
      return conflictLine(c, {
        hhmm,
        service: b ? eventTitle(b.eventTypeId) : null,
        client: b?.attendeeName ?? null,
        staff: resources.find((r) => r.id === c.resourceId)?.name ?? null,
      });
    }),
  );
  async function commitConflict(opts: MoveOpts) {
    const ask = conflictAsk;
    conflictAsk = null;
    if (!ask) return;
    if (ask.scope.mutationScope !== mutationScope || ask.scope.timeZone !== timeZone) {
      temporalError = m.cal_gesture_scope_changed();
      return;
    }
    // "Move anyway" paints first too — the same overlay as the drop, over every
    // member when the refused operation was a container move.
    const lead = bookings.find((b) => b.id === ask.id);
    const ids =
      ask.opts?.group && lead?.groupId
        ? bookings
            .filter((b) => b.groupId === lead.groupId && b.resourceId === lead.resourceId)
            .map((b) => b.id)
        : [ask.id];
    optimistic = { ...optimistic, ...Object.fromEntries(ids.map((id) => [id, ask.next])) };
    // A refused reclassifying drop retries with its lane writes too (they were
    // rolled back with the move), so the overlay covers the lane again.
    const props = ask.opts?.properties ?? [];
    if (props.length)
      optimisticLane = {
        ...optimisticLane,
        ...Object.fromEntries(props.map((p) => [p.recordId, p.value])),
      };
    // The refused operation first, the answer on top: `{ group: true }` +
    // `{ overrideConflicts: true }` is still one container call.
    try {
      await moveWithClosureConfirmation(ask.id, ask.next, { ...ask.opts, ...opts }, ask.scope, () =>
        clearOptimistic([...ids, ...props.map((p) => p.recordId)]),
      );
      if (props.length) await cv.refetch(props.map((p) => p.recordId)).catch(() => {});
      await tick();
    } catch {
      temporalError = m.sched_move_failed();
    } finally {
      clearOptimistic([...ids, ...props.map((p) => p.recordId)]);
    }
  }
</script>

<svelte:window
  onpointermove={drag ? onDragMove : undefined}
  onpointerup={drag ? onDragEnd : undefined}
  onpointercancel={drag ? onDragCancel : undefined}
/>

<!-- Products sold with the visit (spec 120): a fixed section, read-only. A line
     that cost nothing is a gift. -->
{#snippet soldProducts(list: SoldProduct[])}
  {#if list.length}
    <dl class="hc-row hc-products">
      <dt class="t-caption">{m.pos_calendar_products()}</dt>
      <dd class="t-body">
        {#each list as p, i (i)}
          <span class="hc-prod">
            {p.qty} × {p.description}
            {#if p.total === 0}<span class="hc-gift">({m.pos_calendar_gift()})</span>{/if}
          </span>
        {/each}
      </dd>
    </dl>
  {/if}
{/snippet}

<!-- The per-booking hover card of a LONE booking. A multi-service event shows
     `defaultVisitCard` instead, and its per-service detail lives in the tray. -->
{#snippet defaultBookingCard(sel: CalendarBooking, touch: boolean = false)}
  {@const displayStatus = presentedStatus(sel)}
  {@const selTone = statusTones[displayStatus] ?? null}
  {@const sold = productsForVisit([sel])}
  <div class="hover-card">
    <div class="hc-head">
      <span class="t-label hc-time">{hhmm(sel.start)} – {hhmm(sel.end)}</span>
      <span class="hc-head-end">
        {#if touch || !hoverHidden.has('status')}
          {#if selTone}
            <Badge variant="semantic" value={selTone} size="sm">{statusLabel(displayStatus)}</Badge>
          {:else}
            <Badge size="sm">{statusLabel(displayStatus)}</Badge>
          {/if}
        {/if}
        {#if sel.reconfirm}
          <Badge variant="semantic" value="warning" size="sm">{m.sched_reconfirm_badge()}</Badge>
        {/if}
      </span>
    </div>
    {#each hoverRows as f (f)}
      <!-- Above the actions, so the buttons stay last. -->
      {#if f === 'actions'}{@render soldProducts(sold)}{/if}
      {#if f === 'title' && touch}
        <!-- The sheet has its own "Open appointment" button. -->
        <p class="t-title hc-title">
          {eventTitle(sel.eventTypeId)}
          {#if sel.checkup}<Badge size="sm">{m.cal_checkup_badge()}</Badge>{/if}
        </p>
      {:else if f === 'title'}
        <!-- The title IS the opener (owner ask 2026-09-26: no "Open" button); the
             expand glyph slides in on hover/focus so the affordance reads
             without taking a slot when idle. -->
        <Button
          variant="ghost"
          size="sm"
          class="hc-title-btn"
          aria-label={m.cal_open()}
          onclick={() => onopen(sel.id)}
        >
          <span class="t-title hc-title">
            {eventTitle(sel.eventTypeId)}
            {#if sel.checkup}<Badge size="sm">{m.cal_checkup_badge()}</Badge>{/if}
          </span>
          <SquareArrowOutUpRight class="hc-open-ic" size={iconSizes.sm} />
        </Button>
      {:else if f === 'staff'}
        <dl class="hc-row">
          <dt class="t-caption">{m.cal_staff()}</dt>
          <dd class="t-body">{resourceName(sel.resourceId)}</dd>
        </dl>
      {:else if f === 'client'}
        <!-- ONE block, per the owner's nesting ask: the name on the first line
             and each enabled sub-item as a caption under it. Hiding `client`
             takes the phone with it — a sub-item has no slot of its own. -->
        <dl class="hc-row">
          <dt class="t-caption">{m.cal_client()}</dt>
          <dd class="t-body">
            {sel.attendeeName ?? '—'}
            {#if !hoverHidden.has('phone') && sel.attendeePhone}
              <span class="t-caption hc-sub">{sel.attendeePhone}</span>
            {/if}
          </dd>
        </dl>
      {:else if f === 'notes' && sel.notes}
        <dl class="hc-row">
          <dt class="t-caption">{m.sched_detail_notes()}</dt>
          <dd class="t-body hc-notes">{sel.notes}</dd>
        </dl>
      {:else if f === 'tags' && sel.tags?.length}
        <div class="hc-tags">
          {#each sel.tags as t (t.origin + t.id)}
            <TagChip
              size="sm"
              name={t.name}
              color={t.color}
              origin={t.origin === 'own' ? undefined : t.origin}
              dashed={t.origin !== 'own'}
            />
          {/each}
        </div>
      {:else if f === 'chips' && chips}
        <div class="hc-chips">{@render chips(sel)}</div>
      {:else if f === 'actions'}
        <div
          class="hc-actions"
          data-action-scope="row"
          class:is-touch={touch}
          use:closeSheetOnPress={touch}
        >
          {#if actions}{@render actions(sel, { touch })}{/if}
        </div>
      {/if}
    {/each}
    {#if !hoverRows.includes('actions')}{@render soldProducts(sold)}{/if}
  </div>
{/snippet}

<!-- A multi-service event's card: only what its services SHARE — the event's
     window and status, the client, the chair, the tag union and a read-only list
     of the services. No member selector, no per-member action: a click opens the
     appointment, and the hint says so. -->
{#snippet defaultVisitCard(box: BookingBox, touch: boolean = false)}
  {@const b = box.statusLead}
  {@const displayStatus = presentedBoxStatus(box)}
  {@const tone = statusTones[displayStatus] ?? null}
  {@const cancelledN = inactiveMemberCount(box)}
  <div class="hover-card">
    <div class="hc-head">
      <span class="t-label hc-time">{hhmm(box.start)} – {hhmm(box.end)}</span>
      <span class="hc-head-end">
        {#if touch || !hoverHidden.has('status')}
          {#if tone}
            <Badge variant="semantic" value={tone} size="sm">{statusLabel(displayStatus)}</Badge>
          {:else}
            <Badge size="sm">{statusLabel(displayStatus)}</Badge>
          {/if}
        {/if}
        {#if box.members.some((x) => x.reconfirm)}
          <Badge variant="semantic" value="warning" size="sm">{m.sched_reconfirm_badge()}</Badge>
        {/if}
      </span>
    </div>
    {#each hoverRows as f (f)}
      {#if f === 'title'}
        <!-- Plain text, not the opener: the whole box is the opener, so the
             title slot carries the service COUNT instead. A
             cancelled member (owner ask 2026-09-29: cancelling the lead must
             not read the whole visit as cancelled) stays findable via this
             caption rather than a separate box. -->
        <p class="t-title hc-title">
          {m.cal_visit_title({ n: box.members.length })}
          {#if cancelledN > 0}
            <span class="t-caption hc-sub">{m.cal_members_cancelled({ n: cancelledN })}</span>
          {/if}
        </p>
      {:else if f === 'staff'}
        <dl class="hc-row">
          <dt class="t-caption">{m.cal_staff()}</dt>
          <dd class="t-body">{resourceName(b.resourceId)}</dd>
        </dl>
      {:else if f === 'client'}
        <dl class="hc-row">
          <dt class="t-caption">{m.cal_client()}</dt>
          <dd class="t-body">
            {b.attendeeName ?? '—'}
            {#if !hoverHidden.has('phone') && b.attendeePhone}
              <span class="t-caption hc-sub">{b.attendeePhone}</span>
            {/if}
          </dd>
        </dl>
      {:else if f === 'tags'}
        {@const tags = boxTags(box)}
        {#if tags.length}
          <div class="hc-tags">
            {#each tags as t (t.origin + t.id)}
              <TagChip
                size="sm"
                name={t.name}
                color={t.color}
                origin={t.origin === 'own' ? undefined : t.origin}
                dashed={t.origin !== 'own'}
              />
            {/each}
          </div>
        {/if}
      {/if}
    {/each}
    <!-- The services themselves, read-only: the tray is where one of them is
         edited. -->
    <ul class="hc-plist">
      {#each box.members as mb (mb.id)}
        <li class="t-caption" class:is-inactive={isInactiveMemberStatus(mb.status)}>
          <span class="hc-m-time">{m.cal_visit_member_length({ minutes: memberMinutes(mb) })}</span>
          <span aria-hidden="true">·</span>
          <span class="hc-m-name">{eventTitle(mb.eventTypeId)}</span>
          {#if isInactiveMemberStatus(mb.status)}
            <span class="hc-m-status">{statusLabel(mb.status)}</span>
          {/if}
        </li>
      {/each}
    </ul>
    {@render soldProducts(productsForVisit(box.members))}
    <p class="t-caption hc-hint">{m.cal_visit_open_hint()}</p>
  </div>
{/snippet}

<!-- The root: `...rest` first so a caller can never clobber the class/style the
     grid needs, then the published geometry vars, then the caller's own style
     (last wins, so an override lands). -->
<!-- The range label. A snippet because it is the picker's trigger when
     `features.datePicker` is on and plain text when it is off; the spinner is
     absolutely positioned inside the label's fixed min-width either way, so a
     week fetch can never shift the toolbar. -->
<!-- One root row of the options kebab: label, current value, chevron. -->
{#snippet kebabRow(page: KebabPage, label: string, value: string)}
  <Button variant="ghost" size="sm" class="cc-row" onclick={() => (kebabPage = page)}>
    <span class="cc-row-label">{label}</span>
    <span class="cc-row-value truncate">{value}</span>
    <ChevronRight size={iconSizes.sm} />
  </Button>
{/snippet}
{#snippet kebabBack(title: string)}
  <Button variant="ghost" size="sm" class="cc-back" onclick={() => (kebabPage = 'root')}>
    <ChevronLeft size={iconSizes.sm} />
    <span class="sr-only">{m.common_back()}</span>
    <span class="cc-back-title">{title}</span>
  </Button>
{/snippet}

{#snippet kebabBody()}
  {#if kebabPage === 'root'}
    <!-- Tickets are not on the month grid (see the TODO by `.m-body` below), so
             the split has nothing to toggle there. -->
    {#if feat.split && invoices !== undefined && !monthRunway}
      <Toggle
        size="sm"
        checked={split}
        label={m.cal_split_label()}
        onchange={(v) => onsplit?.(v)}
      />
    {/if}
    {#if onsubby && !monthRunway && !compact}
      {@render kebabRow('sub', m.cal_subcolumns_label(), optionLabel(subOptions, subBy))}
    {/if}
    {#if feat.colorPicker && oncolorby && !oncontextmenu}
      {@render kebabRow('block', m.cal_color_block(), optionLabel(colorOptions, blockColorBy))}
      {@render kebabRow('sliver', m.cal_color_sliver(), optionLabel(colorOptions, sliverColorBy))}
    {/if}
    {#if feat.weekDaysStepper && onweekdays && runway && !compact}
      <!-- Per-viewer preference (owner ask 2026-09-25): how many day columns
               the week runway shows at once. Day/month views ignore it, so the
               stepper is hidden rather than inert there. -->
      <div class="wd-row">
        <span class="t-caption wd-label">{m.cal_week_days_label()}</span>
        <div class="wd-stepper">
          <Button
            variant="ghost"
            size="xs"
            shape="icon"
            aria-label={m.cal_week_days_fewer()}
            disabled={weekDays <= WEEK_DAYS_MIN}
            onclick={() => stepWeekDays(-1)}
          >
            <Minus size={iconSizes.xs} />
          </Button>
          <span class="wd-value">{weekDays}</span>
          <Button
            variant="ghost"
            size="xs"
            shape="icon"
            aria-label={m.cal_week_days_more()}
            disabled={weekDays >= WEEK_DAYS_MAX}
            onclick={() => stepWeekDays(1)}
          >
            <Plus size={iconSizes.xs} />
          </Button>
        </div>
      </div>
    {/if}
    <!-- A surface whose events have a context menu configures their
               appearance THERE (owner 2026-10-13); the pages stay mounted below
               because the menu's "Reorder…" row still opens them. -->
    {#if feat.fieldsMenu && !oncontextmenu}
      {@render kebabRow(
        'blockFields',
        m.cal_block_fields(),
        String(blockFieldItems.length - blockHidden.size),
      )}
      {@render kebabRow(
        'cardFields',
        m.cal_card_fields(),
        String(hoverFieldItems.length - hoverHidden.size),
      )}
    {/if}
    {#if kebabItems}{@render kebabItems()}{/if}
  {:else}
    {@render kebabBack(
      kebabPage === 'sub'
        ? m.cal_subcolumns_label()
        : kebabPage === 'block'
          ? m.cal_color_block()
          : kebabPage === 'sliver'
            ? m.cal_color_sliver()
            : kebabPage === 'blockFields'
              ? m.cal_block_fields()
              : m.cal_card_fields(),
    )}
    {#if kebabPage === 'sub'}
      <!-- TODO(handoff): a drop reclassifies only for a custom column (its
                 value) and staff (the chair). status / kind / service / tags stay
                 derived views — writing them needs their own endpoints (status has
                 a workflow); ledger in
                 proposals/2026-10-02-hub-calendar-time-scale-subcolumns.md. -->
      <ColorSourcePicker
        label=""
        value={subBy}
        options={subOptions}
        onchange={(v) => onsubby?.(subOptions.some((o) => o.value === v) ? String(v) : 'none')}
      />
      {#if cv.canManage}
        <Button
          variant="ghost"
          size="xs"
          class="cc-manage"
          onclick={() => (customManagerOpen = true)}
        >
          {m.cal_subcolumns_manage()}
        </Button>
      {/if}
    {:else if kebabPage === 'block'}
      <ColorSourcePicker
        label=""
        value={blockColorBy}
        options={colorOptions}
        onchange={(v) => oncolorby?.({ block: colorSourceOf(v), sliver: sliverColorBy })}
      />
    {:else if kebabPage === 'sliver'}
      <ColorSourcePicker
        label=""
        value={sliverColorBy}
        options={colorOptions}
        onchange={(v) => oncolorby?.({ block: blockColorBy, sliver: colorSourceOf(v) })}
      />
    {:else if kebabPage === 'blockFields'}
      <FieldsList
        heading=""
        fields={blockFieldItems}
        hidden={blockHidden}
        order={blockOrder}
        ontoggle={toggleBlockField}
        onmove={moveBlockField}
        lockedKeys={BLOCK_LOCKED}
      />
    {:else}
      <FieldsList
        heading=""
        fields={hoverFieldItems}
        hidden={hoverHidden}
        order={hoverOrder}
        ontoggle={toggleHoverField}
        onmove={moveHoverField}
        lockedKeys={HOVER_LOCKED}
      />
    {/if}
  {/if}
{/snippet}

{#snippet datePickerBody()}
  <div class="date-picker">
    <div class="dp-head">
      <Button
        variant="ghost"
        size="sm"
        shape="icon"
        aria-label={m.sched_prev()}
        onclick={() => (pickerAnchor = shiftCalendarMonth(pickerAnchor, -1))}
      >
        <ChevronLeft size={iconSizes.sm} />
      </Button>
      <span class="dp-month">
        {formatDateKey(pickerAnchor, { month: 'long', year: 'numeric' })}
      </span>
      <Button
        variant="ghost"
        size="sm"
        shape="icon"
        aria-label={m.sched_next()}
        onclick={() => (pickerAnchor = shiftCalendarMonth(pickerAnchor, 1))}
      >
        <ChevronRight size={iconSizes.sm} />
      </Button>
    </div>
    <div class="dp-weekdays">
      {#each pickerWeekdays as w, i (i)}
        <span>{w}</span>
      {/each}
    </div>
    <div class="dp-grid">
      {#each monthGridDays(pickerAnchor) as d (d)}
        <Button
          variant="ghost"
          size="xs"
          class="dp-day {d.slice(0, 7) !== pickerAnchor.slice(0, 7) ? 'is-muted' : ''} {d === today
            ? 'is-today'
            : ''} {selectedDays.has(d) ? 'is-selected' : ''}"
          onclick={() => pickDate(d)}
        >
          {Number(d.slice(8, 10))}
        </Button>
      {/each}
    </div>
  </div>
{/snippet}

{#snippet dateLabel(id?: string)}
  <span class="cal-date" {id} aria-busy={busy}>
    {rangeLabel}
    {#if busy}<Spinner size="xs" class="cal-busy" />{/if}
  </span>
{/snippet}

<div
  {...rest}
  class="cal-root {klass ?? ''}"
  onpointerdowncapture={(e) => (lastPointerType = e.pointerType)}
  onpointerupcapture={(e) => (lastPointerType = e.pointerType)}
  onkeydowncapture={() => (lastPointerType = '')}
  style="--cal-gutter:{gutterPx}px;--cal-head-h:{headHeightPx}px;--cal-month-row:{compact
    ? COMPACT_MONTH_ROW_REM
    : monthRowRem}rem;--cal-col-min:{Math.max(132, subs.length * MIN_SUB_PX)}px;{styleProp ?? ''}"
>
  {#if temporalError}
    <p class="t-caption text-destructive" role="alert">{temporalError}</p>
  {/if}
  {#if onwindowretry}
    <CalendarWindowIssues {windows} onretry={onwindowretry} />
  {/if}
  {#if compact}
    <div class="cal-toolbar is-compact" data-action-scope="collection">
      {#if feat.datePicker}
        <Button
          variant="ghost"
          size="sm"
          class="cc-date-btn"
          aria-haspopup="dialog"
          onclick={() => (pickerOpen = true)}
        >
          {@render dateLabel()}
        </Button>
      {:else}
        {@render dateLabel()}
      {/if}
      <Button
        variant="ghost"
        size="sm"
        class="cc-view-btn"
        aria-haspopup="dialog"
        onclick={() => (viewSheetOpen = true)}
      >
        <span>{viewName(view)}</span>
        <ChevronDown size={iconSizes.sm} />
      </Button>
      {#if tools}<div class="cal-tools" data-action-scope="collection">{@render tools()}</div>{/if}
      {#if feat.kebab}
        <Button
          variant="ghost"
          size="sm"
          shape="icon"
          class="cc-more-btn"
          aria-haspopup="dialog"
          aria-label={[
            m.cal_options_label(),
            kebabBadge && kebabBadge > 0 ? String(kebabBadge) : '',
            kebabAttention ? m.cal_compact_attention() : '',
          ]
            .filter(Boolean)
            .join(', ')}
          onclick={() => (kebabOpen = true)}
        >
          <MoreVertical size={iconSizes.md} />
          {#if kebabBadge && kebabBadge > 0}
            <Badge size="sm" class="cc-badge">{kebabBadge}</Badge>
          {/if}
          {#if kebabAttention}
            <span class="cc-dot" aria-hidden="true"></span>
          {/if}
        </Button>
      {/if}
    </div>
    {#if view === 'day' || runway || agendaOn}
      <WeekStrip
        {date}
        {today}
        onday={(d) => goToDay(d)}
        onweek={(dir) => goToDay(shiftCalendarDate(date, 'week', dir))}
      />
    {/if}

    <Sheet bind:open={viewSheetOpen} title={m.cal_compact_sheet_view()} placement="bottom">
      <div class="sheet-body">
        <div class="view-opts" role="radiogroup" aria-label={m.cal_view_label()}>
          {#each compactViews as v (v.value)}
            <Button
              variant="ghost"
              class="vopt"
              role="radio"
              aria-checked={view === v.value}
              onclick={() => {
                onview(v.value);
                viewSheetOpen = false;
              }}
            >
              <span>{v.label}</span>
              {#if view === v.value}<Check size={iconSizes.md} />{/if}
            </Button>
          {/each}
        </div>
        {#if toolbarStart}
          <p class="t-caption sheet-caption">{m.cal_compact_layout()}</p>
          <div class="sheet-layout">{@render toolbarStart()}</div>
        {/if}
      </div>
    </Sheet>
    <Sheet bind:open={pickerOpen} title={m.cal_compact_sheet_date()} placement="bottom">
      <div class="sheet-body">
        {@render datePickerBody()}
        <Button
          variant="ghost"
          size="sm"
          onclick={() => {
            goToDay(today);
            pickerOpen = false;
          }}
        >
          {m.sched_today()}
        </Button>
      </div>
    </Sheet>
    <Sheet bind:open={kebabOpen} title={m.cal_compact_sheet_more()} placement="bottom">
      <div class="sheet-body cc-panel">{@render kebabBody()}</div>
    </Sheet>
  {:else}
    <div class="cal-toolbar" data-action-scope="collection">
      {#if toolbarStart}{@render toolbarStart()}{/if}
      {#if feat.viewSwitcher}
        <SegmentedControl
          items={viewItems}
          value={view}
          aria-label={m.cal_view_label()}
          onValueChange={(v) => onview(v as CalendarView)}
        />
      {/if}
      <div class="cal-nav">
        <Button
          variant="ghost"
          size="sm"
          class="nav-btn"
          aria-label={m.sched_prev()}
          onclick={() => step(-1)}
        >
          <ChevronLeft size={iconSizes.md} />
        </Button>
        {#if !feat.datePicker}
          <!-- No picker: the label is the same element, just not a trigger. -->
          {@render dateLabel()}
        {:else}
          <Popover bind:open={pickerOpen} placement="bottom" labelledBy="{uid}-date">
            {#snippet trigger()}
              {@render dateLabel(`${uid}-date`)}
            {/snippet}
            {@render datePickerBody()}
          </Popover>
        {/if}
        <Button
          variant="ghost"
          size="sm"
          class="nav-btn"
          aria-label={m.sched_next()}
          onclick={() => step(1)}
        >
          <ChevronRight size={iconSizes.md} />
        </Button>
        <Button variant="ghost" size="sm" onclick={() => goToDay(today)}>{m.sched_today()}</Button>
      </div>
      <!-- ONE kebab holds every per-viewer calendar config (owner directive
         2026-09-25): the Invoiced|Scheduled split, the two colour sources and the
         event-block layout. A `Popover`, not a `Dropdown`: it holds CONTROLS, not
         menu items. `features.kebab:false` drops it whole — a surface that wants
         no per-viewer options wants no trigger either. -->
      {#if feat.kebab}
        <Popover placement="bottom-end" bind:open={kebabOpen} label={m.cal_options_label()}>
          {#snippet trigger()}
            <span class="cc-trigger">
              <MoreVertical size={iconSizes.sm} />
              <span class="sr-only">{m.cal_options_label()}</span>
            </span>
          {/snippet}
          <div class="cc-panel">{@render kebabBody()}</div>
        </Popover>
      {/if}
      {#if tools}<div class="cal-tools" data-action-scope="collection">{@render tools()}</div>{/if}
    </div>
  {/if}

  {#if feat.tapSummary}
    <!-- Tap summary (touch/pen only): the SAME card the hover shows, once, in
         touch mode, with the two built-in ways on. -->
    <Sheet bind:open={summaryOpen} title={m.cal_touch_summary_title()} placement="bottom">
      {#if summary}
        {@const box = summary.box}
        <div class="sheet-body">
          {#if box.members.length > 1}
            {#if visitCard}{@render visitCard(box)}{:else}{@render defaultVisitCard(box, true)}{/if}
          {:else if hoverCard}
            {@render hoverCard(box.statusLead, box)}
          {:else}
            {@render defaultBookingCard(box.statusLead, true)}
          {/if}
          <div class="summary-go">
            {#if onmove}
              <Button variant="outline" size="md" onclick={() => summaryGo({ reschedule: true })}>
                {m.board_move_to()}
              </Button>
            {/if}
            <Button variant="primary" size="md" onclick={() => summaryGo()}>
              {m.cal_open_appointment()}
            </Button>
          </div>
        </div>
      {/if}
    </Sheet>
  {/if}

  <!-- The grid region owns scroll (the toolbar above it never scrolls away):
     one scroll owner per screen, per the layout contract. In the week views it
     scrolls BOTH axes: x walks the day runway (snapped per day), y is the time
     axis (free). `is-runway` only goes on once the columns are measured, so SSR
     and the first paint still use the plain flex layout below. -->
  <div
    class="cal-scroll"
    class:is-week={runway}
    class:is-runway={measured}
    class:is-month={monthRunway}
    class:is-month-runway={monthMeasured}
    class:is-scaling={scaling !== null}
    class:is-compact={compact}
    data-dense
    bind:this={scrollEl}
    use:longpress={{ ms: 400, slop: 12, onhold: onHold, onend: onHoldEnd }}
    onscroll={runway || monthRunway ? onScroll : undefined}
    onscrollend={(runway || monthRunway) && HAS_SCROLLEND ? settle : undefined}
  >
    {#if agendaOn}
      <!-- TODO(handoff): the agenda lists every booking in `bookings` — the whole
         LOADED window — while the range label names the focused week, so
         `?view=agenda` reads "Sep 28 – Oct 4" over a list that starts Sep 21.
         Either clip to `calendarDays(date, view)` or relabel. Ledger §41,
         proposals/2026-09-25-hub-pos-calendar-color-followups.md. -->
      <!-- Agenda: one heading per day, one row per booking. The row is a real
         Button (so it is the keyboard path too) carrying the same colour
         contract as an event block — the sliver on its leading edge — and the
         same hover card the grid shows. -->
      <div class="agenda">
        {#if agendaGroups.length === 0 && !compact}
          {#if empty}{@render empty()}{:else}<EmptyState title={m.cal_agenda_empty()} />{/if}
        {/if}
        {#each agendaGroups as group (group.day)}
          <h3 class="t-label ag-day" class:is-today={group.day === today}>
            {formatDateKey(group.day, {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
            })}
          </h3>
          <ul class="ag-list">
            {#each closuresOn(group.day) as c (c.id)}
              <li>
                <Button
                  variant="ghost"
                  class="ag-row ag-closed"
                  aria-label={closureName(c)}
                  onclick={() => (closureOpen = c)}
                >
                  <span class="ag-time">{closureSpan(c)}</span>
                  <span class="ag-main truncate">{m.cal_closure_label({ reason: c.reason })}</span>
                </Button>
              </li>
            {/each}
            {#if group.boxes.length === 0 && closuresOn(group.day).length === 0}
              <li class="ag-empty t-caption">{m.cal_agenda_day_empty()}</li>
            {/if}
            {#each group.boxes as box (box.key)}
              {@const b = box.statusLead}
              {@const visit = box.members.length > 1}
              {@const displayStatus = presentedBoxStatus(box)}
              {@const tone = statusTones[displayStatus] ?? null}
              {@const sliver =
                sliverColorBy === 'status'
                  ? (toneBorders[tone ?? ''] ?? 'var(--color-border-strong)')
                  : bookingColor(sliverColorBy, b, colorCtx)}
              <li>
                <Tooltip
                  asChild
                  interactive
                  bare
                  placement="right"
                  openDelay={180}
                  closeDelay={320}
                  id="ag-{box.key}"
                >
                  {#snippet content()}
                    {#if visit}
                      {@render (visitCard ?? defaultVisitCard)(box)}
                    {:else if hoverCard}
                      {@render hoverCard(b, box)}
                    {:else}
                      {@render defaultBookingCard(b)}
                    {/if}
                  {/snippet}
                  {#snippet children(trigger)}
                    <Button
                      {...trigger ?? {}}
                      variant="ghost"
                      class="ag-row"
                      style="border-left-color:{sliver ?? 'var(--color-accent)'}"
                      onclick={() => openBox(b.id, box)}
                    >
                      {#if compact}
                        {@const staff = resources.find((r) => r.id === b.resourceId)?.name}
                        {@const who = [b.attendeeName, staff].filter(Boolean).join(' · ')}
                        <span class="ag-time is-stack">
                          <span>{hhmm(box.start)}</span>
                          <span class="ag-end">{hhmm(box.end)}</span>
                        </span>
                        <span class="ag-main">
                          <span class="ag-title truncate">
                            {box.members.map((mb) => eventTitle(mb.eventTypeId)).join(', ')}
                          </span>
                          {#if who}<span class="ag-sub truncate">{who}</span>{/if}
                        </span>
                        {#if tone}
                          <Badge variant="semantic" value={tone} size="sm"
                            >{statusLabel(displayStatus)}</Badge
                          >
                        {:else}
                          <Badge size="sm">{statusLabel(displayStatus)}</Badge>
                        {/if}
                      {:else}
                        <span class="ag-time">{hhmm(box.start)} – {hhmm(box.end)}</span>
                        <span class="ag-title truncate">
                          {box.members.map((mb) => eventTitle(mb.eventTypeId)).join(', ')}
                        </span>
                        <span class="ag-staff truncate">{resourceName(b.resourceId)}</span>
                      {/if}
                    </Button>
                  {/snippet}
                </Tooltip>
              </li>
            {/each}
          </ul>
        {/each}
      </div>
    {:else if monthRunway}
      <!-- Month = a VERTICAL runway of ISO-week rows: the weekday header is the
         only sticky part, `.m-rows` is the runway (its height is what makes the
         scroller scroll a year) and the rendered rows sit on it absolutely at
         `index * rowH`. Before the first measurement the rows stay in normal
         flow, which is exactly the classic 6-row grid of `date`'s month — so SSR
         and the first paint render a correct month with no JS.
         Resources are irrelevant here (a cell shows chips, not chairs), so the
         "no resources" empty state below is deliberately not in this branch. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="month" class:is-runway={monthMeasured} onpointerdowncapture={monthGridDown}>
        <div class="m-weekdays">
          {#each pickerWeekdays as w, i (i)}
            <span>{w}</span>
          {/each}
        </div>
        <div
          class="m-rows"
          bind:this={monthRowsEl}
          style={monthMeasured ? `height:${RUNWAY_ROWS * rowH}px` : undefined}
        >
          {#each monthRows as row (row.key)}
            <div class="m-row" style={monthMeasured ? `top:${row.index * rowH}px` : undefined}>
              {#each row.cells as cell (cell.day)}
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                  class="m-cell"
                  class:is-today={cell.isToday}
                  class:is-closed={closuresOn(cell.day).length > 0}
                  class:is-outside={cell.day.slice(0, 7) !== labelMonth}
                  ondragover={(e) => monthCellDragOver(e, cell.day)}
                  ondrop={(e) => (e.preventDefault(), (monthHint = null))}
                  onpointerleave={(e) => monthCellLeave(e, cell.day)}
                >
                  <!-- Empty-space affordance, the same full-area shared Button the
                     week tracks use — it sits FIRST so `.m-body` (positioned, and
                     later in tree order) paints and clicks above it. -->
                  {#if onslot && feat.createDblClick && !compact}
                    <Button
                      variant="ghost"
                      class="slot-layer"
                      aria-label={m.cal_new_here()}
                      ondblclick={() => onslot?.(cell.day, MONTH_NEW_TIME, null)}
                      onkeydown={(e: KeyboardEvent) =>
                        e.key === 'Enter' && onslot?.(cell.day, MONTH_NEW_TIME, null)}
                    >
                      <Plus size={iconSizes.sm} />
                    </Button>
                  {/if}
                  <!-- Month is a NAVIGATION and SIGNAL view (HC-021, cluster
                     invariant 7). What it supports, and the one-click way to the
                     surface for what it does not:
                       open booking      chip click → `openBox(lead)` (unchanged)
                       hover/focus card  the week box's own Tooltip + card
                       grouped visit     ×N badge + visit card + "Open day"
                       invoiced split    an "N invoiced" chip → day view (split
                                         stays on there); no per-cell divider
                       move / resize /   NOT here — a drag attempt or an external
                       external drop     drop shows "Open the day to move", which
                                         opens the day; nothing commits
                       create            unchanged (`onslot` at MONTH_NEW_TIME)
                     Day-snapped drag in month was decided against: the time
                     track is the editing surface; month provides the jump. -->
                  {#if compact}
                    {@const full = formatDateKey(cell.day, {
                      weekday: 'long',
                      day: 'numeric',
                      month: 'long',
                    })}
                    {@const count =
                      cell.active === 1
                        ? m.cal_month_count_one()
                        : m.cal_month_count_other({ n: cell.active })}
                    <!-- Phone: the whole cell is ONE button to the day (the day
                       number's own behaviour). The visible bits are aria-hidden
                       and the sr-only name carries the same words (WCAG 2.5.3). -->
                    <Button
                      variant="ghost"
                      class="m-day"
                      aria-current={cell.isToday ? 'date' : undefined}
                      onclick={() => openDay(cell.day)}
                    >
                      <span class="m-day-num" aria-hidden="true">{cell.num}</span>
                      {#if cell.active > 0}
                        <span class="m-count" aria-hidden="true">{cell.active}</span>
                      {/if}
                      <span class="sr-only"
                        >{cell.active > 0
                          ? `${full}, ${count}`
                          : full}{#each closuresOn(cell.day) as c (c.id)}, {closureName(
                            c,
                          )}{/each}</span
                      >
                    </Button>
                  {:else}
                    <div class="m-body">
                      <!-- A single click opens the day view, so the owner's
                       double-click gesture lands there too — a day number that
                       did nothing until the second click is a dead affordance. -->
                      <Button
                        variant="ghost"
                        size="xs"
                        class="m-num"
                        aria-label={formatDateKey(cell.day, {
                          weekday: 'long',
                          day: 'numeric',
                          month: 'long',
                        })}
                        onclick={() => openDay(cell.day)}
                        ondblclick={() => openDay(cell.day)}
                      >
                        {cell.num}
                      </Button>
                      {#each closuresOn(cell.day) as c (c.id)}
                        <Button
                          variant="ghost"
                          size="xs"
                          class="m-closed"
                          aria-label={closureName(c)}
                          onclick={() => (closureOpen = c)}
                        >
                          <span class="truncate">{m.cal_closure_label({ reason: c.reason })}</span>
                        </Button>
                      {/each}
                      {#if monthHint === cell.day}
                        <!-- The refusal, in place of the chips so it is always on
                         screen; a real Button, so Enter is the keyboard path. -->
                        <div class="m-hint-wrap" aria-live="polite">
                          <Button
                            variant="ghost"
                            size="xs"
                            class="m-hint"
                            onclick={() => openDay(cell.day)}
                          >
                            {m.cal_month_move_hint()}
                          </Button>
                        </div>
                      {/if}
                      {#each monthHint === cell.day ? [] : cell.boxes as box (box.key)}
                        {@const b = box.statusLead}
                        {@const visit = box.members.length > 1}
                        {@const displayStatus = presentedBoxStatus(box)}
                        {@const tone = statusTones[displayStatus] ?? null}
                        {@const blockBg = bookingColor(blockColorBy, b, colorCtx)}
                        {@const sliver =
                          sliverColorBy === 'status'
                            ? (toneBorders[tone ?? ''] ?? 'var(--color-border-strong)')
                            : bookingColor(sliverColorBy, b, colorCtx)}
                        <!-- Same colour contract as an event block, so the viewer's
                         two colour sources apply on both surfaces — and the same
                         hover/focus card (HC-021A). -->
                        <Tooltip
                          asChild
                          interactive
                          bare
                          placement="bottom"
                          openDelay={180}
                          closeDelay={320}
                          id="mchip-{cell.day}-{box.key}"
                        >
                          {#snippet content()}
                            {#if visit}
                              <div class="m-visit-card">
                                {@render (visitCard ?? defaultVisitCard)(box)}
                                <Button size="xs" variant="ghost" onclick={() => openDay(cell.day)}
                                  >{m.cal_month_open_day()}</Button
                                >
                              </div>
                            {:else if hoverCard}
                              {@render hoverCard(b, box)}
                            {:else}
                              {@render defaultBookingCard(b)}
                            {/if}
                          {/snippet}
                          {#snippet children(trigger)}
                            <Button
                              {...trigger ?? {}}
                              variant="ghost"
                              size="xs"
                              class="m-chip {displayStatus} {blockColorBy === 'status'
                                ? tone
                                  ? `tone-${tone}`
                                  : 'tone-neutral'
                                : blockBg
                                  ? 'has-color'
                                  : 'tone-neutral'} {visit ? 'is-visit' : ''}"
                              style="border-left-color:{sliver ??
                                'var(--color-accent)'};--evt-c:{blockBg ?? 'transparent'}"
                              aria-describedby={visit ? `mcount-${cell.day}-${box.key}` : undefined}
                              onpointerdown={(e: PointerEvent) => monthChipDown(e, cell.day)}
                              onpointermove={monthChipMove}
                              onpointerup={monthChipUp}
                              onpointercancel={monthChipUp}
                              onclick={() => openBox(b.id, box)}
                            >
                              <span class="m-chip-t">{hhmm(box.start)}</span>
                              <span class="m-chip-n truncate">{chipLabel(box)}</span>
                              {#if displayStatus === TO_CLOSE}
                                <span class="sr-only">{statusLabel(displayStatus)}</span>
                              {/if}
                              {#if visit}
                                <span class="m-chip-c" aria-hidden="true"
                                  >×{box.members.length}</span
                                >
                                <span class="sr-only" id="mcount-{cell.day}-{box.key}"
                                  >{m.cal_visit_title({ n: box.members.length })}</span
                                >
                              {/if}
                            </Button>
                          {/snippet}
                        </Tooltip>
                      {/each}
                      {#if cell.invoiced > 0 && monthHint !== cell.day}
                        <!-- The split's signal: tickets that day, as a jump to the
                         day view where the invoiced column lives. -->
                        <Button
                          variant="ghost"
                          size="xs"
                          class="m-inv"
                          onclick={() => openDay(cell.day)}
                        >
                          <Receipt size={iconSizes.xs} />
                          {m.cal_month_invoiced({ n: cell.invoiced })}
                        </Button>
                      {/if}
                      {#if cell.more > 0}
                        <Button
                          variant="ghost"
                          size="xs"
                          class="m-more"
                          onclick={() => openDay(cell.day)}
                        >
                          {m.cal_month_more({ n: cell.more })}
                        </Button>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          {/each}
        </div>
      </div>
    {:else if resources.length === 0}
      <EmptyState title={m.sched_empty_resources()} />
    {:else}
      <div class="cal">
        <div class="axis" bind:this={axisEl}>
          <div class="axis-head"></div>
          <!-- The gutter IS the scale control: drag it down to stretch the hours,
             up to compress them (owner ask 2026-10-02). A slider for the
             keyboard; pointer capture keeps the gesture alive off the gutter. -->
          <div
            class="axis-scale"
            role="slider"
            tabindex="0"
            aria-label={m.cal_scale_label()}
            aria-valuemin={minHourPx}
            aria-valuemax={PX_PER_HOUR_MAX}
            aria-valuenow={hourPx}
            aria-orientation="vertical"
            onpointerdown={beginScale}
            onpointermove={moveScale}
            onpointerup={endScale}
            onpointercancel={endScale}
            onkeydown={keyScale}
          >
            {#each HOURS as h (h)}
              <div class="hour-label" style="height:{hourPx}px">
                {String(h).padStart(2, '0')}:00
              </div>
            {/each}
          </div>
        </div>

        <!-- In runway mode `.cols` is the full runway: its width is what makes the
           scroller scroll a year, and the rendered columns sit on it absolutely
           at `index * colW`. Its height is stated explicitly because absolute
           children contribute none. -->
        <div
          class="cols"
          bind:this={colsEl}
          style={measured
            ? `width:${RUNWAY_DAYS * colW}px;height:calc(var(--cal-head-h) + ${TRACK_H}px)`
            : undefined}
        >
          {#each columns as col (col.key)}
            <div
              class="col"
              class:is-today={col.isToday}
              class:is-day-selected={selectedDay === col.day}
              class:is-all={col.key === '__all__'}
              class:is-refusing={drag?.active &&
                drag.colKey === col.key &&
                drag.refusedLane !== null}
              style="--sx:{col.invoices ? '50%' : '0%'};--sw:{col.invoices
                ? '50%'
                : '100%'};{measured ? `left:${col.index * colW}px;width:${colW}px` : ''}"
            >
              <!-- Header labels (HC-023): no native `title` — a truncated name
                 opens the shared Tooltip on hover, TAP or focus (the span is
                 focusable for exactly that), and only while it is actually cut
                 off (`observeTruncation`), so untruncated heads add no noise. -->
              <div class="col-head">
                {#if col.dot}<span class="dot" style="background:{col.dot}"></span>{/if}
                {#if onday && runway}
                  <Button
                    variant="ghost"
                    size="xs"
                    class="head-day"
                    aria-pressed={selectedDay === col.day}
                    onclick={() => onday(col.day)}
                  >
                    <span class="head-name">{col.label}</span>
                    {#if col.sub}<span class="head-sub">{col.sub}</span>{/if}
                  </Button>
                {:else}
                  <Tooltip label={col.label} asChild tapToOpen disabled={!truncated[col.key]}>
                    {#snippet children(trigger)}
                      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                      <span
                        {...trigger ?? {}}
                        class="head-name truncate"
                        tabindex="0"
                        use:observeTruncation={(t) => setTruncated(col.key, t)}>{col.label}</span
                      >
                    {/snippet}
                  </Tooltip>
                  {#if col.sub}<span class="head-sub">{col.sub}</span>{/if}
                {/if}
                {#if col.invoices}
                  <span class="head-split">
                    <span>{m.cal_col_invoiced()}</span><span
                      >{subs.length ? '' : m.cal_col_scheduled()}</span
                    >
                  </span>
                {/if}
                {#if subs.length && viewOnlyAxis}
                  <!-- HC-014: said ONCE per column, not once per lane — the cue
                     belongs to the AXIS, and a lane head's accessible name must
                     stay the lane's own label. -->
                  <span class="head-vo" title={m.cal_axis_view_only_hint()}
                    >{m.cal_axis_view_only()}</span
                  >
                {/if}
                {#if subs.length}
                  <!-- Over the scheduled region only (`--sx`/`--sw`), so it shares
                     the row with the "Invoiced" label when the split is on. -->
                  <span class="head-subs" style="grid-template-columns:repeat({subs.length},1fr)">
                    {#each subs as s, i (s.id)}
                      {@const subKey = `${col.key}/${s.id}`}
                      <Tooltip label={s.label} asChild tapToOpen disabled={!truncated[subKey]}>
                        {#snippet children(trigger)}
                          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                          <span
                            {...trigger ?? {}}
                            class="head-sub-cell truncate"
                            class:is-refused={drag?.active &&
                              drag.colKey === col.key &&
                              drag.refusedLane === i}
                            tabindex="0"
                            use:observeTruncation={(t) => setTruncated(subKey, t)}
                            >{#if s.color}<span class="dot" style="background:{s.color}"
                              ></span>{/if}{s.label}</span
                          >
                        {/snippet}
                      </Tooltip>
                    {/each}
                  </span>
                {/if}
              </div>

              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <!-- Drop target only; the keyboard path is the tray's "Pick a time". -->
              <div
                class="track"
                class:is-split={col.invoices !== null}
                style="height:{TRACK_H}px"
                ondragover={(e) => onTrackDragOver(e, col)}
                ondragleave={() => (dropHint = null)}
                ondrop={(e) => onTrackDrop(e, col)}
              >
                {#each HOURS as h (h)}
                  <div class="gridline" style="top:{(h - startHour) * hourPx}px"></div>
                {/each}

                {#if col.invoices}<div class="split-line"></div>{/if}
                {#each subs.slice(1) as _, i (i)}
                  <div
                    class="sub-line"
                    style="left:calc(var(--sx) + var(--sw) * {(i + 1) / subs.length})"
                  ></div>
                {/each}
                {#each offHours(col) as band, i (i)}
                  <div class="offhours" style="top:{band.top}px;height:{band.height}px"></div>
                {/each}

                <!-- Background sits FIRST so the absolutely-positioned events that
                   follow paint above it — no z-index needed. -->
                {#if onslot && (feat.createDrag || feat.createDblClick || feat.createClick)}
                  <Button
                    variant="ghost"
                    class="slot-layer slot-layer-track"
                    aria-label={m.cal_new_here()}
                    ondblclick={feat.createDblClick ? (e: MouseEvent) => slotAt(e, col) : undefined}
                    onclick={feat.createClick
                      ? (e: MouseEvent) => e.detail > 0 && slotAt(e, col)
                      : undefined}
                    onpointerdown={feat.createDrag
                      ? (e: PointerEvent) => beginCreate(e, col)
                      : undefined}
                    onpointermove={feat.createDrag ? moveCreate : undefined}
                    onpointerup={feat.createDrag
                      ? (e: PointerEvent) => endCreate(e, col)
                      : undefined}
                    onpointercancel={feat.createDrag ? resetGesture : undefined}
                    data-col-key={col.key}
                    onkeydown={(e: KeyboardEvent) =>
                      e.key === 'Enter' && onslot?.(col.day, MONTH_NEW_TIME, col.resourceId)}
                  ></Button>
                {/if}

                <!-- Agenda closures (spec 147): the band ignores the pointer like
                   `.offhours`, so grid gestures and drops pass through; only its
                   label is a control. Events paint above it (later in tree order). -->
                {#each closureBands(col) as band (band.c.id)}
                  <div class="closure" style="top:{band.top}px;height:{band.height}px">
                    <Button
                      variant="ghost"
                      size="xs"
                      class="closure-label"
                      aria-label={closureName(band.c)}
                      onclick={() => (closureOpen = band.c)}
                    >
                      <span class="truncate">{m.cal_closure_label({ reason: band.c.reason })}</span>
                    </Button>
                  </div>
                {/each}

                {#each slotBands(col) as band (band.start)}
                  <Button
                    variant="ghost"
                    class="open-slot"
                    data-dense
                    aria-label={m.cal_open_slot({
                      day: `${col.label} ${col.sub ?? ''}`.trim(),
                      time: band.time,
                    })}
                    style="top:{band.top}px;height:{band.height}px"
                    onclick={() => onslot?.(col.day, band.time, col.resourceId)}
                  >
                    <span aria-hidden="true">{band.time}</span>
                  </Button>
                {/each}

                <!-- Containment (HC-022): committed boxes live in `.track-clip`,
                   which clips to the track — a 06:30 booking on a 07:00 grid
                   paints from the top edge with a "Starts 06:30" marker instead
                   of a hit area under the sticky header. The clip is a CHILD of
                   `.track` (never `.track` itself): the sticky `.col-head`/`.axis`
                   tiers stay outside it, and `overflow: clip` makes no scroll
                   container. Ghosts and the now-line sit in the unclipped
                   `.track-overlay` sibling below. -->
                <div class="track-clip">
                  {#each col.events as box (box.key)}
                    <!-- `box.statusLead` is the box's TONE/title identity (chair,
                     client, colour) — the first ACTIVE member, so cancelling
                     the lead doesn't paint the whole visit as cancelled while
                     its siblings are still active (owner ask 2026-09-29). A
                     MERGED visit adds more `members`, and its card shows only
                     what they SHARE — a click opens the appointment, where the
                     per-service detail lives. -->
                    {@const b = box.statusLead}
                    {@const visit = box.members.length > 1}
                    {@const cancelledN = visit ? inactiveMemberCount(box) : 0}
                    {@const displayStatus = presentedBoxStatus(box)}
                    {@const tone = statusTones[displayStatus] ?? null}
                    {@const blockBg = bookingColor(blockColorBy, b, colorCtx)}
                    {@const sliver =
                      sliverColorBy === 'status'
                        ? (toneBorders[tone ?? ''] ?? 'var(--color-border-strong)')
                        : bookingColor(sliverColorBy, b, colorCtx)}
                    <!-- `pack`'s `top`/`height` are the truth drags read; the box
                     RENDERS the clamped copy (`track-clip.ts`). A box entirely
                     off the track is not painted at all. -->
                    {@const clip = clipToTrack(box.top, box.height, TRACK_H)}
                    {@const clipId = `clip-${col.key}-${box.key}`}
                    {#if clip}
                      <Tooltip
                        asChild
                        interactive
                        bare
                        placement="right"
                        openDelay={180}
                        closeDelay={320}
                        id="evt-{box.key}"
                      >
                        {#snippet content()}
                          {#if visit}
                            {@render (visitCard ?? defaultVisitCard)(box)}
                          {:else if hoverCard}
                            {@render hoverCard(b, box)}
                          {:else}
                            {@render defaultBookingCard(b)}
                          {/if}
                        {/snippet}
                        {#snippet children(trigger)}
                          <Button
                            {...trigger ?? {}}
                            variant="ghost"
                            class="evt {displayStatus} {blockColorBy === 'status'
                              ? tone
                                ? `tone-${tone}`
                                : 'tone-neutral'
                              : blockBg
                                ? 'has-color'
                                : 'tone-neutral'} {b.checkup ? 'is-checkup' : ''} {visit
                              ? 'is-visit'
                              : ''} {drag?.active && drag.boxKey === box.key
                              ? 'is-dragging'
                              : ''} {mergeTarget?.colKey === col.key &&
                            mergeTarget.onto.key === box.key
                              ? 'is-merge-target'
                              : ''} {clip.clippedTop ? 'is-clipped-top' : ''} {clip.clippedBottom
                              ? 'is-clipped-bottom'
                              : ''}"
                            style="top:{clip.top}px;height:{clip.height}px;left:calc(var(--sx) + var(--sw) * {(box.sub +
                              box.lane / box.lanes) /
                              box.subs} + var(--space-0-5));width:calc(var(--sw) / {box.subs *
                              box.lanes} - var(--space-2));border-left-color:{sliver ??
                              'var(--color-accent)'};--evt-c:{blockBg ?? 'transparent'}"
                            aria-describedby={[
                              clip.clippedTop && `${clipId}-t`,
                              clip.clippedBottom && `${clipId}-b`,
                            ]
                              .filter(Boolean)
                              .join(' ') || undefined}
                            data-booking-id={box.lead.id}
                            data-box-key={box.key}
                            data-col-key={col.key}
                            data-sub={box.subs > 1 ? box.sub : undefined}
                            onclick={() => openBox(box.lead.id, box)}
                            oncontextmenu={(e: MouseEvent) => boxContextMenu(e, box)}
                            onkeydown={(e: KeyboardEvent) => boxMenuKey(e, box)}
                          >
                            <!-- svelte-ignore a11y_no_static_element_interactions -->
                            <!-- Pointer-only enhancement: the enclosing Button is the
                           keyboard path (open → edit the time in the drawer). -->
                            <span
                              class="evt-in"
                              class:draggable={!!onmove}
                              onpointerdown={(e) => beginDrag(e, box, col, 'move')}
                            >
                              <!-- Continuation markers: the part of the booking that
                             lies outside the configured hours is named, not
                             silently cut (HC-022). -->
                              {#if clip.clippedTop}
                                <span class="evt-clip is-top" id="{clipId}-t"
                                  >{m.cal_clip_starts({ time: hhmm(box.start) })}</span
                                >
                              {/if}
                              {#if clip.clippedBottom}
                                <span class="evt-clip is-bottom" id="{clipId}-b"
                                  >{m.cal_clip_ends({ time: hhmm(box.end) })}</span
                                >
                              {/if}
                              <!-- Per-viewer block layout: the FIRST visible line gets
                             `.evt-lead` (the bold/primary row the time used to
                             own unconditionally), so hiding the time promotes
                             whatever the viewer put on top instead of leaving an
                             empty leading row. A merged visit reads as the client
                             plus one `service` line listing its procedures. -->
                              {#if block}{@render block(b, box)}{/if}
                              {#each block ? [] : blockRows as f, i (f)}
                                {#if f === 'time'}
                                  <span class="evt-t" class:evt-lead={i === 0}
                                    >{hhmm(box.start)}</span
                                  >
                                {:else if f === 'service'}
                                  <span class="evt-s truncate" class:evt-lead={i === 0}>
                                    {box.members.map((mb) => eventTitle(mb.eventTypeId)).join(', ')}
                                  </span>
                                {:else if f === 'client'}
                                  <span class="evt-a truncate" class:evt-lead={i === 0}>
                                    {b.attendeeName ?? ''}
                                  </span>
                                {/if}
                              {/each}
                              {#if !block && !blockHidden.has('tags')}
                                {@const tags = boxTags(box)}
                                {#if tags.length}
                                  <span class="evt-tags">
                                    {#each tags.slice(0, 6) as t (t.origin + t.id)}
                                      <TagDot name={t.name} color={t.color} origin={t.origin} />
                                    {/each}
                                  </span>
                                {/if}
                              {/if}
                              {#if productsForVisit(box.members).length}
                                <span class="evt-products">
                                  <ShoppingBag
                                    size={iconSizes.xs}
                                    aria-label={m.pos_calendar_products_marker()}
                                  />
                                </span>
                              {/if}
                              {#if cancelledN > 0}
                                <span class="evt-cancelled t-caption truncate"
                                  >{m.cal_members_cancelled({ n: cancelledN })}</span
                                >
                              {/if}
                              <!-- Same inline height the block is painted with: no measuring. -->
                              {#if clip.height >= STATUS_LINE_MIN_PX + (cancelledN > 0 ? STATUS_LINE_EXTRA_PX : 0) + (clip.clippedBottom ? STATUS_LINE_EXTRA_PX : 0)}
                                {@const StatusIcon = statusIcon(displayStatus)}
                                <span class="evt-status t-caption" aria-hidden="true">
                                  <StatusIcon size={iconSizes.xs} aria-hidden="true" />
                                  <span class="truncate">{statusLabel(displayStatus)}</span>
                                </span>
                              {/if}
                              <!-- Day, full range and status for screen readers, after the
                                   visible text (hidden text, not an aria-label: WCAG 2.5.3). -->
                              <span class="sr-only"
                                >{blockDetail({
                                  day: formatDateKey(dayOf(box.start), {
                                    weekday: 'long',
                                    day: 'numeric',
                                    month: 'long',
                                  }),
                                  start: hhmm(box.start),
                                  end: hhmm(box.end),
                                  status: statusLabel(displayStatus),
                                })}</span
                              >
                              {#if onmove}
                                <span
                                  class="evt-resize"
                                  aria-hidden="true"
                                  onpointerdown={(e) => beginDrag(e, box, col, 'resize')}
                                ></span>
                              {/if}
                            </span>
                          </Button>
                        {/snippet}
                      </Tooltip>
                    {/if}
                  {/each}

                  {#each col.invoices ?? [] as inv (inv.key)}
                    {@const clip = clipToTrack(inv.top, inv.height, TRACK_H)}
                    {#if clip}
                      <Tooltip
                        asChild
                        interactive
                        bare
                        placement="right"
                        openDelay={180}
                        closeDelay={320}
                        id="inv-{inv.key}"
                      >
                        {#snippet content()}
                          <div class="hover-card">
                            <div class="hc-head">
                              <span class="t-label hc-time">{hhmm(inv.at)}</span>
                              <Badge variant="semantic" value="success" size="sm"
                                >{formatMoney(inv.total, inv.currency)}</Badge
                              >
                            </div>
                            {#each inv.items as t (t.id)}
                              <div class="hc-ticket">
                                <p class="t-title hc-title">
                                  {m.cal_invoice_ticket({ id: t.humanId ?? t.id.slice(0, 8) })}
                                  <span class="t-caption"
                                    >· {t.customerName ?? '—'} · {formatMoney(
                                      t.total,
                                      t.currency,
                                    )}</span
                                  >
                                </p>
                                <ul class="hc-lines">
                                  {#each t.lines as l (l.id)}
                                    <li>
                                      <span class="t-body">{l.description}</span>
                                      {#if l.bookingId}
                                        {@const bid = l.bookingId}
                                        <Button
                                          size="xs"
                                          variant="ghost"
                                          onclick={() => onopen(bid)}
                                          >{m.cal_open_appointment()}</Button
                                        >
                                      {:else}
                                        <span class="t-caption"
                                          >{m.cal_no_linked_appointment()}</span
                                        >
                                      {/if}
                                    </li>
                                  {/each}
                                </ul>
                              </div>
                            {/each}
                          </div>
                        {/snippet}
                        {#snippet children(trigger)}
                          <div
                            {...trigger ?? {}}
                            class="inv"
                            class:is-clipped-top={clip.clippedTop}
                            class:is-clipped-bottom={clip.clippedBottom}
                            style="top:{clip.top}px;height:{clip.height}px;left:calc(var(--sw) * {inv.lane /
                              inv.lanes} + var(--space-0-5));width:calc(var(--sw) / {inv.lanes} - var(--space-2))"
                          >
                            <span class="evt-t"><Receipt size={iconSizes.xs} /> {hhmm(inv.at)}</span
                            >
                            <span class="evt-s truncate">
                              {formatMoney(inv.total, inv.currency)}{inv.items.length > 1
                                ? ` · ×${inv.items.length}`
                                : ''}
                            </span>
                            <span class="evt-a truncate">{inv.items[0].customerName ?? ''}</span>
                          </div>
                        {/snippet}
                      </Tooltip>
                    {/if}
                  {/each}
                </div>

                <!-- Everything that may legitimately leave the track: the create
                   and drag ghosts, the now-line and the drop hint.
                   Pointer-transparent throughout. -->
                <div class="track-overlay">
                  {#if pickedSlot}
                    {@const band = pickedBand(col)}
                    {#if band}
                      <div
                        class="picked-slot"
                        style="top:{band.top}px;height:{band.height}px"
                      ></div>
                    {/if}
                  {/if}
                  {#if onslot && (feat.createDrag || feat.createDblClick) && createSpan?.colKey === col.key}
                    <div
                      class="slot-ghost"
                      style="top:{((createSpan.start - DAY_START) / 60) *
                        hourPx}px;height:{((createSpan.end - createSpan.start) / 60) * hourPx}px"
                      aria-hidden="true"
                    >
                      <Plus size={iconSizes.sm} />
                      <span class="slot-ghost-t"
                        >{minLabel(createSpan.start)} – {minLabel(createSpan.end)}</span
                      >
                    </div>
                  {/if}

                  <!-- Current time. DOM order alone does the layering — after the
                   event/ticket boxes so it paints over them, before the drop
                   hint and drag ghost so an in-flight drag stays readable; no
                   z-index, local or global, is involved.
                   Day view draws ONE continuous rule across all columns instead
                   (owner ask 2026-09-25) — see `.now-line-all` after the loop. -->
                  {#if feat.nowLine && view !== 'day' && col.isToday && nowTop !== null}
                    <div class="now-line" style="top:{nowTop}px" aria-hidden="true"></div>
                  {/if}

                  {#if dropHint && dropHint.colKey === col.key}
                    <div class="drop-hint" style="top:{dropHint.top}px">
                      <span class="evt-t">{dropHint.label}</span>
                    </div>
                  {/if}

                  <!-- The ghost says what the DROP will do, not only where it lands:
                   over a compatible visit it stops quoting a time range (the
                   merge re-times the booking to the visit's window anyway) and
                   names the action instead. -->
                  {#if ghost && ghost.colKey === col.key}
                    <div
                      class="evt-ghost"
                      class:is-merge={!!mergeTarget}
                      class:is-refused={(drag?.refusedLane ?? null) !== null}
                      data-sub={ghost.subs > 1 ? ghost.sub : undefined}
                      style="top:{ghost.top}px;height:{ghost.height}px;left:calc(var(--sx) + var(--sw) * {ghost.sub /
                        ghost.subs} + var(--space-0-5));width:calc(var(--sw) / {ghost.subs} - var(--space-1))"
                    >
                      <span class="evt-t"
                        >{mergeTarget
                          ? m.cal_merge_hint()
                          : (drag?.refusedLane ?? null) !== null
                            ? m.cal_axis_view_only_hint()
                            : `${minLabel(ghost.startMin)} – ${minLabel(ghost.endMin)}`}</span
                      >
                    </div>
                  {/if}
                </div>
              </div>
            </div>
          {/each}
          <!-- Day view: the columns are all the SAME day, so one rule across the
             whole grid reads as the time of day (owner ask 2026-09-25) where a
             per-column rule read as N separate marks. Positioned on `.cols` and
             offset by the sticky header band, so it lines up with the tracks;
             it stays BELOW `.col-head` (which owns a local tier) and above the
             boxes, which carry no stacking of their own. -->
          {#if feat.nowLine && view === 'day' && date === today && nowTop !== null}
            <div
              class="now-line now-line-all"
              style="top:calc(var(--cal-head-h) + {nowTop}px)"
              aria-hidden="true"
            ></div>
          {/if}
        </div>
      </div>
    {/if}
  </div>
</div>

<!-- The reschedule was REFUSED for a real reason (the chair is taken, buffers
     included). One dialog naming the clash beats a toast with a raw ISO range:
     it offers the three answers an operator actually has. -->
<!-- The custom-column manager lives OUTSIDE the kebab popover: the popover
     unmounts on an outside click, and the modal's own clicks are outside it. -->
{#if onsubby}
  <CustomPropertyManager
    bind:open={customManagerOpen}
    scopeKey={BOOKINGS_TABLE}
    tableId={BOOKINGS_TABLE}
    definitions={cv.defs}
    canManage={cv.canManage}
    loadFailed={cv.failed}
    actions={cv.managerActions}
    onchanged={cv.upsertDef}
    onloaded={cv.setDefs}
    isScopeCurrent={(key) => key === BOOKINGS_TABLE}
    onreload={cv.load}
  />
{/if}
{#if closureOpen}
  {@const c = closureOpen}
  <Dialog open size="sm" title={m.cal_closure_title()} onclose={() => (closureOpen = null)}>
    <p class="t-body">{c.reason}</p>
    <p class="t-caption">
      {formatDateKey(dayOf(c.start), { weekday: 'long', day: 'numeric', month: 'long' })} ·
      {closureSpan(c)}
    </p>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (closureOpen = null)}>{m.cal_closure_keep()}</Button>
      {#if onreopen}
        {#if c.groupSize > 1}
          <Button variant="secondary" onclick={() => reopen(c, true)}>
            {m.cal_closure_reopen_all({ n: c.groupSize })}
          </Button>
        {/if}
        <Button variant="primary" onclick={() => reopen(c, false)}>
          {m.cal_closure_reopen_day()}
        </Button>
      {/if}
    {/snippet}
  </Dialog>
{/if}
{#if conflictAsk}
  <Dialog open size="sm" title={m.cal_conflict_title()} onclose={() => (conflictAsk = null)}>
    <p class="t-body">{m.cal_conflict_intro()}</p>
    <ul class="cf-list">
      {#each conflictLines as line, i (i)}
        <li class="t-body">{line}</li>
      {/each}
    </ul>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (conflictAsk = null)}
        >{m.cal_conflict_pick_other()}</Button
      >
      <Button variant="primary" onclick={() => commitConflict({ overrideConflicts: true })}>
        {m.cal_conflict_move_anyway()}
      </Button>
    {/snippet}
  </Dialog>
{/if}

<ClosureConfirmationDialog bind:this={closureDialog} {timeZone} />

{#if mergeAsk}
  {@const ask = mergeAsk}
  <ConfirmDialog
    open
    title={m.cal_merge_title()}
    message={m.cal_merge_lead({ service: ask.service, client: ask.client })}
    confirmLabel={m.cal_merge_confirm()}
    failureMessage={m.cal_merge_failed()}
    onconfirm={commitMerge}
    onconfirmed={() => (mergeAsk = null)}
    onclose={() => (mergeAsk = null)}
  >
    {#snippet details()}
      <!-- What changes, in the order the operator will see it on the grid:
           the block, its time, then what does NOT change — and the way back. -->
      <dl class="merge-facts">
        <dt class="t-caption">{m.cal_merge_fact_visit()}</dt>
        <dd class="t-body">{ask.services} + {ask.service}</dd>
        <dt class="t-caption">{m.cal_merge_fact_time()}</dt>
        <dd class="t-body">
          {m.cal_merge_fact_time_value({ start: ask.start, end: ask.newEnd, before: ask.end })}
        </dd>
      </dl>
      <p class="t-body merge-keep">{m.cal_merge_fact_keep()}</p>
      <p class="t-caption merge-undo">
        {m.cal_merge_fact_undo({ service: ask.service, length: ask.minutes })}
      </p>
    {/snippet}
  </ConfirmDialog>
{/if}

<style>
  /* The root the toolbar and the scroller live in. It reproduces the flex
     contract they had as bare siblings of a PageShell (`flex:1`, `min-height:0`)
     so wrapping them changed no layout, and it is where the public geometry
     custom properties are published from — see the doc comment. Each of the
     three is declared EXACTLY ONCE, inline from its prop, because the JS
     arithmetic subtracts/measures the same numbers: a second declaration in CSS
     is how they drifted apart before. */
  .cal-root {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  /* Agenda: a plain reading column, not a grid. It scrolls inside `.cal-scroll`
     like every other view, so the padding matches the month/week bodies. */
  .agenda {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding-block: var(--space-2);
  }
  .ag-day {
    position: sticky;
    top: 0;
    /* Sticky chrome is opaque, always — a transparent heading lets the rows
       scroll through it. */
    background: var(--color-surface-1);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    color: var(--color-text-secondary);
    text-transform: capitalize;
  }
  .ag-day.is-today {
    color: var(--color-link);
  }
  .ag-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* Forwarded to a shared `Button`, so the rules need `:global` anchored on a
     scoped ancestor — and the inner row `<span>` needs its own, because that is
     the element the slotted children actually sit in. */
  .ag-list :global(.ag-row) {
    width: 100%;
    height: auto;
    min-height: var(--control-height-sm);
    justify-content: flex-start;
    padding: var(--space-1) var(--space-2);
    border-left: 3px solid var(--color-border-strong);
    border-radius: var(--radius-sm);
    background: var(--color-surface-1);
  }
  .ag-list :global(.ag-row:hover) {
    background: var(--color-surface-2);
  }
  .ag-list :global(.ag-row > span) {
    width: 100%;
    gap: var(--space-3);
    justify-content: flex-start;
  }
  .ag-time.is-stack {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }
  .ag-end {
    color: var(--color-text-tertiary);
  }
  .ag-main {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: flex-start;
    min-width: 0;
  }
  .ag-sub {
    max-width: 100%;
    color: var(--color-text-secondary);
  }
  .ag-empty {
    padding: var(--space-1) var(--space-2);
    color: var(--color-text-tertiary);
  }
  .cal-scroll.is-compact :global(.ag-row) {
    min-height: var(--control-height-touch);
  }
  /* The whole phone month cell is one button; its inner row <span> is the
     element the children actually sit in. */
  .m-cell :global(.m-day) {
    flex: 1;
    width: 100%;
    height: auto;
    min-height: var(--control-height-touch);
    padding: var(--space-0-5);
    border-radius: 0;
  }
  .m-cell :global(.m-day > span) {
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    gap: var(--space-0-5);
    width: 100%;
  }
  /* Today stays at full strength even in a neighbouring month (dimmed, its pill misses AA). */
  .m-cell.is-outside:not(.is-today) :global(.m-day) {
    opacity: 0.6;
  }
  .m-day-num {
    padding: 0 var(--space-1);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .m-cell.is-today .m-day-num {
    background: var(--color-accent);
    border-radius: var(--radius-full);
    color: var(--color-on-accent);
    font-weight: 700;
  }
  .m-count {
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .ag-time {
    flex: none;
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .ag-title {
    flex: 1;
    min-width: 0;
    text-align: start;
    color: var(--color-text-primary);
  }
  .ag-staff {
    flex: none;
    max-width: 30%;
    color: var(--color-text-tertiary);
  }

  .cal-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-4);
  }
  .cal-nav {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  /* Compact / touch viewports: every toolbar control is a 44px pointer target
     (the UI-04 contract `/scheduling/calendar` was certified against before it
     moved onto this grid). A VIEWPORT rule, not a surface one — it covers
     whatever a caller puts in `tools`/`toolbarStart` too, addressed by role
     rather than by any route's class names. */
  @media (max-width: 767.98px), (pointer: coarse) {
    .cal-toolbar :global(button:not([role='switch'])),
    .cal-toolbar :global(select) {
      min-width: var(--control-height-touch);
      min-height: var(--control-height-touch);
    }
    /* A switch keeps its track (a 44px min-size turned the "show linked tags"
       track into a 44px disc that crowded its label — UI-002); its 44px target
       is a transparent hit box centred on the track, so the 44px floor holds
       without resizing the control. */
    .cal-toolbar :global([role='switch']) {
      position: relative;
    }
    .cal-toolbar :global([role='switch'])::before {
      content: '';
      position: absolute;
      inset: min(0px, calc((var(--control-height-touch) - 100%) / -2));
    }
    /* The labelled switch control owns a 44px row, so the hit box above stays
       inside the toolbar instead of running under the grid below it. */
    .cal-tools :global([data-component='toggle-compat']) {
      min-height: var(--control-height-touch);
    }
    /* Route-mounted tools wrap into rows of their own instead of squeezing the
       last control's label into a three-line sliver. */
    .cal-tools {
      flex-wrap: wrap;
      min-width: 0;
    }
    /* The range label owns the row's free space so prev/next/today stay on it
       instead of pushing a 12rem label off the viewport. */
    .cal-nav {
      display: grid;
      grid-template-columns:
        var(--control-height-touch) minmax(0, 1fr) var(--control-height-touch)
        max-content;
      width: 100%;
      min-width: 0;
    }
    .cal-date {
      min-width: 0;
    }
    /* Popover / listbox triggers a caller mounted in `tools` (tag filter, staff
       multi-select): the trigger is the target, whatever renders it. */
    .cal-tools :global([aria-haspopup='listbox']),
    .cal-tools :global([aria-haspopup='dialog']) {
      min-height: var(--control-height-touch);
    }
  }
  /* Compact (phone) toolbar: ONE 48px row. Every control is a touch target via
     the viewport rule above; the date label takes the free space. */
  .cal-toolbar.is-compact {
    flex-wrap: nowrap;
    justify-content: flex-start;
    height: calc(var(--control-height-touch) + var(--space-1));
    gap: var(--space-1);
    padding: 0 var(--space-2);
  }
  .cal-toolbar.is-compact :global(.cc-date-btn) {
    flex: 1;
    min-width: 0;
    justify-content: flex-start;
  }
  .cal-toolbar.is-compact .cal-date {
    min-width: 0;
    font-size: var(--font-size-body);
  }
  .cal-toolbar.is-compact :global(.cc-view-btn > span) {
    gap: var(--space-1);
  }
  .cal-toolbar.is-compact .cal-tools {
    flex-wrap: nowrap;
  }
  .cal-toolbar.is-compact :global(.cc-more-btn) {
    position: relative;
  }
  .cal-toolbar.is-compact :global(.cc-badge) {
    position: absolute;
    top: 0;
    right: 0;
  }
  .cc-dot {
    position: absolute;
    /* Bottom corner: the count badge owns the top one. */
    bottom: var(--space-2);
    right: var(--space-2);
    width: var(--space-2);
    height: var(--space-2);
    border-radius: var(--radius-full);
    background: var(--color-warning-fg);
  }
  /* Bottom sheets end clear of the floating "+" and the assistant launcher. */
  .sheet-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding-bottom: calc(env(safe-area-inset-bottom, 0px) + var(--space-12) + var(--space-6));
  }
  .view-opts {
    display: flex;
    flex-direction: column;
  }
  .view-opts :global(.vopt) {
    width: 100%;
    min-height: var(--control-height-touch);
    justify-content: flex-start;
  }
  .view-opts :global(.vopt > span) {
    width: 100%;
    justify-content: space-between;
  }
  .sheet-caption {
    color: var(--color-text-secondary);
  }
  .sheet-layout {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .cal-date {
    display: inline-block;
    position: relative;
    min-width: 12rem;
    text-align: center;
    font-weight: 600;
    font-size: var(--font-size-page-title);
    font-variant-numeric: tabular-nums;
  }
  /* Week-fetch indicator: absolutely positioned inside the label's own
     min-width so it can never move the toolbar (`aria-busy` on the label
     carries the same news to assistive tech). Forwarded class ⇒ `:global`. */
  .cal-date :global(.cal-busy) {
    position: absolute;
    right: 0;
    top: 0;
    bottom: 0;
    margin: auto;
    color: var(--color-text-tertiary);
  }
  /* Forwarded to a shared `Button`, so it needs `:global` anchored on a scoped
     ancestor — a plain `.nav-btn` rule compiles and ships dead. */
  .cal-nav :global(.nav-btn) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-1);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    color: var(--color-text-primary);
  }
  .cal-nav :global(.nav-btn:hover) {
    background: var(--color-surface-2);
    border-color: var(--color-accent);
  }

  .cal-scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
    /* NO top padding. A sticky child's offsets resolve against this scroller's
       CONTENT box, so any padding-top leaves a strip between the toolbar and the
       stuck header band that the scrolling grid shows through — the "gap that
       shows content behind it" (owner report 2026-09-25: the 07:00 label and the
       top of the grid bleeding above the column heads). The header band is
       flush with the scroller's top edge instead, and the toolbar above already
       carries its own padding. */
    padding: 0 var(--space-card) var(--space-card);
    /* The grid's three sticky tiers (column head < gutter < corner) only have to
       beat EACH OTHER. Expressed in global layer tokens they also beat the app's
       navigation, so the gutter (dropdown) and corner (popover) painted over the
       sidebar and its tooltips (owner report 2026-09-22). `isolate` gives the
       grid its own stacking context, and the tiers below are named LOCAL steps
       inside it — they order the grid and can never escape this box. */
    isolation: isolate;
    --cal-tier-col-head: 1;
    --cal-tier-axis: 2;
    --cal-tier-corner: 3;
  }
  /* Room for the host's floating buttons (it sets `--cal-fab-room`). */
  .cal-scroll.is-compact {
    padding-bottom: calc(var(--space-card) + var(--cal-fab-room, 0px));
  }
  /* Week views: the grid scrolls edge to edge. The horizontal padding goes
     BEFORE the first measurement (not with `.is-runway` below) — it is part of
     the content box `colW` is measured from, and a padded box would offset
     every snap position by it. `scroll-padding-left` insets the snapport by the
     sticky gutter, which is what makes `scrollLeft === columnIndex * colW`. */
  .cal-scroll.is-week {
    padding-inline: 0;
    scroll-padding-left: var(--cal-gutter);
  }
  /* Runway mode = week view WITH a measured column width: the x axis snaps per
     day and the columns leave the flex flow onto the runway. */
  .cal-scroll.is-runway {
    scroll-snap-type: x mandatory;
  }
  .cal-scroll.is-runway .cols {
    /* Width comes from the inline runway width, so no flex growth/shrink. */
    flex: none;
  }
  /* Month view: the runway is VERTICAL, so the snap axis and the scroll padding
     swap over. `scroll-padding-top` insets the snapport by the sticky weekday
     header, which is what makes `scrollTop === rowIndex * rowH` — the y twin of
     the gutter inset above. */
  .cal-scroll.is-month {
    padding-inline: 0;
    scroll-padding-top: var(--cal-head-h);
  }
  .cal-scroll.is-month-runway {
    scroll-snap-type: y mandatory;
  }
  .cal-scroll.is-runway .col {
    position: absolute;
    top: 0;
    /* The runway decides the width; `min-width` would fight it on a narrow
       viewport and desynchronise the columns from `scrollLeft`. */
    min-width: 0;
    scroll-snap-align: start;
  }
  .cal {
    display: flex;
    min-width: min-content;
  }
  /* Time gutter: stuck to the LEFT edge of `.cal-scroll` so it survives a
     horizontal scroll (many resource/day columns). Opaque so the track's
     absolutely-positioned event boxes don't show through underneath it.
     `.cols` (and each sticky `.col-head` inside it) comes AFTER `.axis` in the
     DOM, so on a horizontal scroll — where the axis and whatever column has
     slid underneath it now occupy the same screen pixels — equal z-index
     would let that later-painted col-head win the tie and cover the gutter.
     One tier above `.col-head` settles that — local to `.cal-scroll`'s
     isolated stacking context, never a global layer. */
  .axis {
    position: sticky;
    left: 0;
    z-index: var(--cal-tier-axis, 2);
    flex-shrink: 0;
    width: var(--cal-gutter, 52px);
    /* Opaque, no backdrop-filter: a translucent/blurred sticky surface let the
       hour labels bleed through the corner and header row (governance:
       sticky = explicit opaque surface). */
    background: var(--color-canvas);
  }
  /* The corner cell also sticks to the TOP — pinned on both axes where the
     gutter and the header row cross. One tier above the gutter itself so it
     wins there too. */
  .axis-head {
    position: sticky;
    top: 0;
    z-index: var(--cal-tier-corner, 3);
    height: var(--cal-head-h, 40px);
    background: var(--color-canvas);
  }
  /* Each label sits just BELOW its own hour line (owner ask 2026-09-25: the
     label's text used to be centred ON the line, so the first one — 07:00 —
     was half above the track and clipped by the header band). Top of text =
     line + a hair, for every hour including the last, which has a full row of
     its own (`TRACK_H` renders endHour's row). */
  .axis-scale {
    cursor: ns-resize;
    touch-action: pan-x pan-y;
    user-select: none;
  }
  /* The pointer is captured, but the cursor follows whatever is under it —
     keep it the resize cursor across the whole grid for the gesture's life. */
  .cal-scroll.is-scaling,
  .cal-scroll.is-scaling * {
    cursor: ns-resize;
  }
  .hour-label {
    font-size: var(--font-size-caption);
    color: var(--color-text-tertiary);
    text-align: right;
    padding: var(--space-0-5) var(--space-2) 0 0;
    font-variant-numeric: tabular-nums;
  }
  .cols {
    display: flex;
    flex: 1;
    gap: 1px;
    /* Anchor for the day view's single continuous now-line. */
    position: relative;
  }
  .col {
    flex: 1;
    min-width: var(--cal-col-min, 132px);
  }
  /* First-in day view: every booking of the day, resource columns unchanged. */
  .col.is-all {
    background: color-mix(in srgb, var(--color-surface-2) 45%, transparent);
  }
  /* Stuck to the TOP of `.cal-scroll` — the day/resource identity of a column
     must stay visible however far down the track a booking sits. Opaque for
     the same reason as `.axis`. */
  .col-head {
    position: sticky;
    top: 0;
    z-index: var(--cal-tier-col-head, 1);
    height: var(--cal-head-h, 40px);
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    font-size: var(--font-size-body);
    font-weight: 500;
    padding: 0 var(--space-2);
    border-bottom: 1px solid var(--color-border);
    color: var(--color-text-primary);
    text-transform: capitalize;
    background: var(--color-canvas);
  }
  .col.is-today .col-head {
    color: var(--color-link);
    border-bottom-color: var(--color-accent);
  }
  .col.is-day-selected {
    background: color-mix(in srgb, var(--color-accent) 6%, transparent);
  }
  .col-head :global(.head-day) {
    align-self: center;
    min-width: 0;
    max-width: 100%;
    padding: 0 var(--space-1);
    margin-left: calc(-1 * var(--space-1));
    color: inherit;
    font: inherit;
    text-transform: inherit;
  }
  .col-head :global(.head-day[aria-pressed='true']) {
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    color: var(--color-link);
  }
  .head-sub {
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
  }
  /* Split view: the two sub-column captions sit on the head's bottom edge. */
  .head-split {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    padding: 0 var(--space-1);
    font-size: var(--font-size-telemetry);
    font-weight: 500;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--color-text-tertiary);
  }
  .head-split span:last-child {
    text-align: right;
  }
  .split-line {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    border-left: 1px dashed var(--color-border-strong);
    pointer-events: none;
  }
  .sub-line {
    position: absolute;
    top: 0;
    bottom: 0;
    border-left: 1px dotted var(--color-border);
    pointer-events: none;
  }
  .head-subs {
    position: absolute;
    left: var(--sx);
    width: var(--sw);
    bottom: 0;
    display: grid;
    padding: 0 var(--space-1);
    gap: var(--space-1);
    font-size: var(--font-size-telemetry);
    font-weight: 500;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--color-text-tertiary);
    text-align: center;
  }
  /* View-only axis (HC-014): the column head says the axis cannot be written,
     and the lane under a refused drag reads as the refusal. */
  .head-vo {
    font-weight: 400;
    text-transform: none;
    letter-spacing: 0;
    color: var(--color-text-tertiary);
  }
  .head-sub-cell.is-refused {
    color: var(--color-danger-fg);
  }
  .col.is-refusing {
    cursor: not-allowed;
  }
  .head-sub-cell .dot {
    display: inline-block;
    width: var(--space-1);
    height: var(--space-1);
    border-radius: var(--radius-full);
    margin-right: var(--space-0-5);
    vertical-align: middle;
  }
  .cc-panel :global(.cc-row) {
    width: 100%;
    justify-content: flex-start;
    height: var(--control-height-md);
    padding: 0 var(--space-2);
  }
  .cc-panel :global(.cc-row > span) {
    width: 100%;
    gap: var(--space-2);
  }
  .cc-row-label {
    flex: 1;
    text-align: left;
    color: var(--color-text-primary);
  }
  .cc-row-value {
    max-width: 9rem;
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
  }
  .cc-panel :global(.cc-back) {
    width: 100%;
    justify-content: flex-start;
    padding: 0 var(--space-1);
    color: var(--color-text-secondary);
  }
  .cc-back-title {
    font-weight: 500;
    color: var(--color-text-primary);
  }
  .cc-panel :global(.cc-manage) {
    align-self: flex-start;
    height: auto;
    min-height: 0;
    padding: 0;
    color: var(--color-link);
  }
  /* Invoice (ticket) box — the money moment, kept visually distinct from
     bookings: success-tinted, receipt glyph, no status ramp. */
  .inv {
    position: absolute;
    display: block;
    min-width: 0;
    padding: var(--space-0-5) var(--space-2);
    overflow: hidden;
    background: var(--color-success-surface);
    border: 1px solid var(--color-success-border);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-elevation-1);
    cursor: default;
  }
  .inv .evt-t {
    display: inline-flex;
    align-items: center;
    gap: var(--space-0-5);
  }
  .hc-ticket + .hc-ticket {
    padding-top: var(--space-2);
    border-top: 1px solid var(--color-border);
  }
  .hc-lines {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .hc-lines li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  /* A checkup follows a paid treatment: dashed edge, no invoice of its own. */
  .track :global(.evt.is-checkup) {
    border-style: dashed;
    border-left-style: solid;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: var(--radius-full);
    flex-shrink: 0;
    align-self: center;
  }
  /* Available hours sit on surface-2; off-hours drop toward the canvas so they
     read darker than the open grid on both light and dark themes. */
  .track {
    position: relative;
    border-left: 1px solid var(--color-border);
    background: var(--color-surface-2);
  }
  /* Containment (HC-022). `.track` itself is NEVER clipped: `overflow` on it
     would be harmless to the sticky tiers (they live on `.col-head`/`.axis`,
     outside it) but would also cut the ghosts and the now-line, which hang
     above the track by design. So committed boxes go in a clipped child and the
     overlays in an unclipped sibling with the SAME geometry — every inline
     `top`/`left` means the same pixel in both. `overflow: clip` (not `hidden`)
     creates no scroll container, so nothing here can ever become a scroll
     owner. Both layers are pointer-transparent: the slot layer underneath keeps
     receiving the empty-space gestures, and only the boxes take events. */
  .track-clip,
  .track-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .track-clip {
    overflow: clip;
  }
  .track-clip > :global(*) {
    pointer-events: auto;
  }
  /* Continuation markers: a box cut by the track edge names the part that
     lies outside the configured hours ("Starts 06:30" / "Ends 22:30"), and the
     cut edge reads as a cut — square and dashed — rather than as the box's
     own end. */
  .track :global(.evt.is-clipped-top),
  .inv.is-clipped-top {
    border-top: 1px dashed var(--color-border-strong);
    border-top-left-radius: 0;
    border-top-right-radius: 0;
  }
  .track :global(.evt.is-clipped-bottom),
  .inv.is-clipped-bottom {
    border-bottom: 1px dashed var(--color-border-strong);
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }
  .evt-clip {
    position: absolute;
    left: 0;
    right: 0;
    padding: 0 var(--space-1);
    font-size: var(--font-size-telemetry);
    line-height: 1.4;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    text-align: center;
    color: var(--color-text-secondary);
    background: var(--color-surface-3);
    pointer-events: none;
  }
  .evt-clip.is-top {
    top: 0;
  }
  .evt-clip.is-bottom {
    bottom: 0;
  }
  /* Off-hours: the darker tint plus a faint diagonal hatch, so "out of bounds"
     reads as a texture and not only as a shade (owner ask 2026-09-20). The
     stripe is a tertiary-text mix at a few percent — visible on every theme,
     never louder than the grid lines. */
  /* Agenda closure (spec 147): the off-hours hatch in the danger triple, over
     the closed time. Ignores the pointer (gestures and drops pass through);
     only its label takes clicks. */
  .closure {
    position: absolute;
    left: 0;
    right: 0;
    --hatch: color-mix(in srgb, var(--color-danger-border) 35%, transparent);
    background-color: color-mix(in srgb, var(--color-danger-surface) 70%, transparent);
    background-image: repeating-linear-gradient(
      -45deg,
      var(--hatch) 0,
      var(--hatch) 1px,
      transparent 1px,
      transparent 8px
    );
    border-left: 3px solid var(--color-danger-border);
    pointer-events: none;
    /* The label must never spill into the neighbouring day (seen on prod 2026-11-23). */
    overflow: hidden;
  }
  /* A free time the host offers: quiet until pointed at, so a full week of them stays calm. */
  .track :global(.open-slot) {
    position: absolute;
    left: var(--space-0-5);
    right: var(--space-0-5);
    width: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    justify-content: flex-start;
    border-radius: var(--radius-sm);
    border: 1px dashed color-mix(in srgb, var(--color-accent) 35%, transparent);
    background: color-mix(in srgb, var(--color-accent) 6%, transparent);
    color: var(--color-text-secondary);
    font-size: var(--font-size-caption);
    overflow: hidden;
  }
  .track :global(.open-slot:hover),
  .track :global(.open-slot:focus-visible) {
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    color: var(--color-text-primary);
  }
  .picked-slot {
    position: absolute;
    left: var(--space-0-5);
    right: var(--space-0-5);
    border: 2px solid var(--color-accent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--color-accent) 18%, transparent);
    pointer-events: none;
  }
  .closure :global(.closure-label) {
    pointer-events: auto;
    display: flex;
    justify-content: flex-start;
    overflow: hidden;
    max-width: 100%;
    height: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    color: var(--color-danger-fg);
    font-weight: 600;
  }
  .closure :global(.closure-label > .truncate) {
    min-width: 0;
  }
  .ag-list :global(.ag-closed) {
    border-left-color: var(--color-danger-border);
    background: var(--color-danger-surface);
    color: var(--color-danger-fg);
  }
  .m-cell.is-closed {
    background: color-mix(in srgb, var(--color-danger-surface) 60%, transparent);
  }
  .m-body :global(.m-closed) {
    align-self: stretch;
    justify-content: flex-start;
    height: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    border-radius: var(--radius-xs);
    background: var(--color-danger-surface);
    color: var(--color-danger-fg);
  }
  .offhours {
    position: absolute;
    left: 0;
    right: 0;
    --hatch: color-mix(in srgb, var(--color-text-tertiary) 7%, transparent);
    background-color: color-mix(in srgb, var(--color-surface-1) 60%, var(--color-canvas));
    background-image: repeating-linear-gradient(
      -45deg,
      var(--hatch) 0,
      var(--hatch) 1px,
      transparent 1px,
      transparent 8px
    );
    pointer-events: none;
  }
  .gridline {
    position: absolute;
    left: 0;
    right: 0;
    border-top: 1px solid var(--color-border);
    opacity: 0.45;
  }

  /* Empty-grid affordance: a full-area shared Button (never a bare native one).
     On a week/day track the click y becomes a snapped start time; in a month cell
     there is no y axis, so it opens the form at `MONTH_NEW_TIME`. Anchored on
     `.cal-scroll` rather than `.track` so BOTH surfaces get the one contract.
     Transparent until hovered. */
  .cal-scroll :global(.slot-layer) {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: flex-start;
    justify-content: flex-end;
    width: 100%;
    height: 100%;
    padding: var(--space-1);
    border-radius: 0;
    background: transparent;
    color: var(--color-text-tertiary);
    opacity: 0;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  .cal-scroll :global(.slot-layer > span) {
    align-items: flex-start;
    height: auto;
  }
  .cal-scroll :global(.slot-layer:active) {
    transform: none;
  }
  .cal-scroll :global(.slot-layer:hover),
  .cal-scroll :global(.slot-layer:focus-visible) {
    background: color-mix(in srgb, var(--color-accent) 6%, transparent);
    opacity: 1;
  }
  /* Day/week: no hover tint at all (owner 2026-09-26) — the only feedback is the
     drag ghost below, and a pinned corner plus would promise the wrong time. */
  .cal-scroll :global(.slot-layer-track),
  .cal-scroll :global(.slot-layer-track:hover) {
    padding: 0;
    background: transparent;
    opacity: 0;
    touch-action: pan-x pan-y;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  /* The span being dragged out. Pointer-transparent so it can never steal the
     drag on a box or the release that books it. */
  .slot-ghost {
    position: absolute;
    left: var(--space-0-5);
    right: var(--space-0-5);
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: 0 var(--space-1);
    border: 1px solid var(--color-accent);
    border-top-width: 2px;
    border-radius: var(--radius-xs);
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    color: var(--color-link);
    pointer-events: none;
    overflow: hidden;
  }
  .slot-ghost-t {
    font-variant-numeric: tabular-nums;
  }

  /* `.evt` is a shared `Button`: its class is invisible to plain scoped CSS, and
     Button renders children inside an inner fixed-height inline-flex `<span>` —
     hence the `> span` override. See governance "Button slot trap". */
  .track :global(.evt) {
    /* A block's height is its duration: no touch-target floor (the shared Button sets one on
       coarse pointers that `data-dense` does not lift). The minimum is the inline height. */
    min-height: 0;
    position: absolute;
    display: block;
    min-width: 0;
    background: var(--color-surface-2);
    border: 1px solid var(--color-border);
    border-left: 3px solid var(--color-accent);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-elevation-1);
    padding: var(--space-0-5) var(--space-2);
    overflow: hidden;
    text-align: left;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  /* A held block (touch long-press) lifts before it moves. */
  .track :global(.evt[data-held]) {
    transform: scale(1.03);
    box-shadow: var(--shadow-elevation-2);
    transition: transform var(--duration-fast) var(--ease-standard);
  }
  @media (prefers-reduced-motion: reduce) {
    .track :global(.evt[data-held]) {
      transform: none;
      transition: none;
    }
  }
  .track :global(.evt:hover) {
    background: var(--color-surface-3);
    box-shadow: var(--shadow-elevation-2);
  }
  /* The inner span fills the box so a long event keeps its text at the TOP
     (Button would centre it) and the whole box is the drag target. */
  .track :global(.evt > span) {
    display: block;
    width: 100%;
    height: 100%;
    align-items: stretch;
  }
  /* Status ramp — one hue per level, the same on the box and on the card chip. */
  .track :global(.evt.tone-info) {
    background: var(--color-info-surface);
  }
  .track :global(.evt.tone-warning) {
    background: var(--color-warning-surface);
  }
  .track :global(.evt.tone-success) {
    background: var(--color-success-surface);
  }
  .track :global(.evt.tone-error) {
    background: var(--color-danger-surface);
  }
  /* Any other colour source paints an arbitrary persisted colour (kind, staff,
     service, tag, category). It arrives as `--evt-c` and is TINTED into the
     surface token, never used raw: the box keeps surface-level contrast so the
     text tokens above it stay readable on every theme. */
  .track :global(.evt.has-color) {
    background: color-mix(
      in srgb,
      var(--evt-c, var(--color-surface-2)) 18%,
      var(--color-surface-2)
    );
  }
  .track :global(.evt.has-color:hover) {
    background: color-mix(
      in srgb,
      var(--evt-c, var(--color-surface-2)) 30%,
      var(--color-surface-2)
    );
  }
  .track :global(.evt.cancelled),
  .track :global(.evt.no_show),
  .track :global(.evt.rejected) {
    opacity: 0.5;
    text-decoration: line-through;
  }
  .evt-in {
    display: block;
    position: relative;
    min-width: 0;
    height: 100%;
  }
  .evt-in.draggable {
    cursor: grab;
    touch-action: pan-x pan-y;
  }
  /* Tag marks sit in the block's top-right corner, not under the text: a
     30-minute block has no room below its title, so an in-flow row was clipped
     and the tags only ever showed in the hover card (owner report 2026-09-20).
     Each mark carries a 1px ring so its colour reads against both the tinted
     block and the canvas. */
  .evt-tags {
    position: absolute;
    top: var(--space-0-5);
    right: var(--space-0-5);
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-0-5);
    max-width: 50%;
  }
  .evt-tags :global(.tag-dot) {
    width: 7px;
    height: 7px;
    outline: 1px solid var(--color-border-strong);
  }
  /* Container-only: a cancelled member no longer paints the whole box (owner
   *  ask 2026-09-29), so it stays findable as a caption on the box itself,
   *  not just the hover card. */
  /* "Products were sold with this visit": bottom-right, clear of the tag marks. */
  .evt-products {
    position: absolute;
    right: var(--space-0-5);
    bottom: var(--space-0-5);
    display: flex;
    color: var(--color-text-secondary);
  }
  .track :global(.evt.to_close),
  .m-body :global(.m-chip.to_close) {
    border-left-style: dashed;
  }

  .evt-status {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-width: 0;
    color: var(--color-text-secondary);
  }
  /* TODO(handoff): on blocks 72 to 90 px tall the products marker (absolute, bottom right)
     can cover the end of this line. Ledger: meta `proposals/2026-11-21-hub-calendar-phones-followups.md` #15. */
  /* In a narrow lane the label gives way, not the icon. */
  .evt-status :global(svg) {
    flex: none;
  }
  .evt-cancelled {
    display: block;
    color: var(--color-text-tertiary);
    max-width: 100%;
  }
  .hc-tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  .cal-tools {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-left: auto;
  }
  /* Calendar-options kebab — same toolbar chip shape as TagFilter's, squared off
     because the label is screen-reader only. */
  .cc-trigger {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-1);
    height: var(--control-height-sm);
    width: var(--control-height-sm);
    border-radius: var(--radius-md);
    border: 1px solid var(--color-border);
    background: var(--color-surface-1);
    color: var(--color-text-secondary);
    font-size: var(--font-size-caption);
  }
  .cc-trigger:hover {
    color: var(--color-text-primary);
  }
  .cc-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-2);
    width: 16rem;
    /* Both field lists live here now (card + block), so the panel can outgrow a
       laptop viewport: it owns its own scroll rather than clipping. */
    max-height: min(70vh, 34rem);
    overflow-y: auto;
  }
  /* In the phone sheet the panel is the sheet's width and the sheet scrolls. */
  .sheet-body.cc-panel {
    width: auto;
    max-height: none;
    overflow-y: visible;
  }
  .wd-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .wd-label {
    color: var(--color-text-secondary);
  }
  .wd-stepper {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }
  .wd-value {
    min-width: 1.5em;
    text-align: center;
    font-variant-numeric: tabular-nums;
    color: var(--color-text-primary);
  }
  .evt-resize {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 6px;
    cursor: ns-resize;
    touch-action: none;
  }
  /* No finger-sized resize edge on a 6px strip: a touch move is the only gesture. */
  @media (pointer: coarse) {
    .evt-resize {
      display: none;
    }
  }
  /* The grid opts out of the 44px button floor (`data-dense`) so short blocks
     keep their real height; what is NOT a block gets the floor back here, with
     the same condition `app.css` uses. */
  @media (pointer: coarse), (max-width: 767.98px) {
    .cal-scroll[data-dense] :global(.ag-row),
    .cal-scroll[data-dense] :global(.m-num),
    .cal-scroll[data-dense] :global(.m-more),
    .cal-scroll[data-dense] :global(.m-inv),
    .cal-scroll[data-dense] :global(.m-hint) {
      min-height: var(--control-height-touch);
    }
  }
  .summary-go {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
  .summary-go :global(button) {
    flex: 1 1 auto;
  }
  .hc-actions.is-touch {
    contain: none;
    flex-wrap: wrap;
  }
  .track :global(.evt.is-dragging) {
    opacity: 0.35;
  }
  /* Drag-over merge feedback (owner ask 2026-09-25). The outline is the signal —
     it is the one property nothing else on a box uses, so it reads on top of
     every colour source — and the tint is repeated for `:hover` because the
     pointer IS over this box while dragging onto it, and `.evt:hover` /
     `.has-color:hover` would otherwise win the background back. Both rules sit
     after the tone/colour blocks above so equal specificity resolves here. */
  .track :global(.evt.is-merge-target),
  .track :global(.evt.is-merge-target:hover) {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
    background: color-mix(in srgb, var(--color-accent) 16%, var(--color-surface-2));
  }
  .drop-hint {
    position: absolute;
    left: var(--space-0-5);
    right: var(--space-0-5);
    height: 2px;
    background: var(--color-accent);
    pointer-events: none;
  }
  .drop-hint .evt-t {
    position: absolute;
    top: var(--space-0-5);
    left: var(--space-1);
    padding: 0 var(--space-1);
    border-radius: var(--radius-xs);
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .evt-ghost {
    position: absolute;
    /* `left`/`width` are inline: the scheduled region (`--sx`/`--sw`) and the
       dragged box's subcolumn — narrow enough that the time label may wrap. */
    overflow: hidden;
    padding: var(--space-0-5) var(--space-2);
    border: 1px dashed var(--color-accent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    pointer-events: none;
  }
  /* Over a merge target the ghost is no longer "a slot you may land in" but a
     committed action, so it firms up: solid border, stronger fill, and its one
     line is the action label. */
  .evt-ghost.is-merge {
    border-style: solid;
    background: color-mix(in srgb, var(--color-accent) 24%, transparent);
  }
  /* Refused lane (HC-014): the ghost stays in the source lane and says why. */
  .evt-ghost.is-refused {
    border-color: var(--color-danger-fg);
    background: var(--color-danger-surface);
  }
  .evt-t,
  .evt-s,
  .evt-a {
    display: block;
    min-width: 0;
    font-size: var(--font-size-caption);
    line-height: 1.3;
  }
  .evt-t {
    font-weight: 600;
    color: var(--color-text-primary);
    font-variant-numeric: tabular-nums;
  }
  .evt-s,
  .evt-a {
    color: var(--color-text-secondary);
  }
  /* The block's lead line is positional, not per-field: whichever configured
     field lands first reads as the bold/primary row, and a time pushed below it
     drops to the secondary weight the service/client lines have. `.evt-t` keeps
     its own bold outside `.evt-in` — the ticket box, drop hint and drag ghost
     reuse the class as their single line. */
  .evt-in .evt-t:not(.evt-lead),
  .evt-in .evt-s,
  .evt-in .evt-a {
    font-weight: 400;
    color: var(--color-text-secondary);
  }
  .evt-in .evt-lead {
    font-weight: 600;
    color: var(--color-text-primary);
  }

  /* Current time on today's track: a 2px rule with a dot at the left edge, the
     same `--color-danger-fg` the event-calendar skin uses for its own now
     indicator, so both calendars read identically. */
  .now-line {
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: var(--color-danger-fg);
    pointer-events: none;
  }
  .now-line::before {
    content: '';
    position: absolute;
    left: 0;
    top: -3px;
    width: 8px;
    height: 8px;
    border-radius: var(--radius-full);
    background: var(--color-danger-fg);
  }
  /* Day view: ONE rule over the whole columns row instead of one per column.
     It lives on `.cols`, so its single dot lands on the gutter's edge and the
     rule crosses every column with no seams at the 1px column gaps. */
  .now-line-all {
    left: 0;
    right: 0;
  }

  /* A merged visit (one client, one chair, several procedures): the block is one
     piece, so it gets a slightly stronger edge than a lone booking rather than
     any new colour of its own — the colour sources still own the fill. */
  .track :global(.evt.is-visit) {
    border-color: var(--color-border-strong);
  }
  /* The services of a multi-service event, READ-ONLY: a plain list, with the
     card carrying nothing per-member. */
  .hc-plist {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .hc-plist li {
    display: flex;
    gap: var(--space-1);
    min-width: 0;
    color: var(--color-text-tertiary);
  }
  .hc-m-time {
    flex-shrink: 0;
    color: var(--color-text-tertiary);
    font-variant-numeric: tabular-nums;
  }
  .hc-m-name {
    min-width: 0;
    color: var(--color-text-secondary);
    overflow-wrap: anywhere;
  }
  /* A cancelled/rejected/no_show member still lists (owner ask 2026-09-29: it
   *  stays findable rather than being physically separated out), struck
   *  through. */
  .hc-plist li.is-inactive .hc-m-name {
    text-decoration: line-through;
    color: var(--color-text-tertiary);
  }
  .hc-m-status {
    flex-shrink: 0;
    color: var(--color-text-tertiary);
  }
  /* What the click does, said once, at the bottom of the container's card. */
  .hc-hint {
    margin: 0;
    color: var(--color-text-tertiary);
  }

  /* Conflict dialog: one line per clash, already formatted by `conflictLine`. */
  .cf-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin: var(--space-2) 0 0;
    padding-left: var(--space-4);
    color: var(--color-text-primary);
  }

  /* Hover card — an INTERACTIVE Zag tooltip panel (open/close intent + Escape
     come from the machine; `bare` drops the label styling so this owns it). */
  .hover-card {
    /* A 2-track grid, not a flex column: label rows are `subgrid` so they share
       ONE label column however the viewer reorders them (per-row `max-content`
       tracks stagger the values — the bar-row contract). */
    display: grid;
    /* `fit-content`, not `max-content`: a row that SPANS both tracks (the title
       button, the actions row) hands its unwrapped width to the intrinsic
       track, and with `max-content` that track swallowed the whole card and
       left the value column 0px wide (client names wrapped one letter per
       line, 2026-09-26). The cap keeps the label column a label column. */
    grid-template-columns: fit-content(6rem) minmax(0, 1fr);
    gap: var(--space-2);
    min-width: 15rem;
    max-width: 20rem;
    padding: var(--space-3);
    background: var(--color-overlay);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
  }
  /* Every block spans both tracks (this also keeps the invoice card's own
     children — `.hc-ticket` — laid out as before). */
  .hover-card > * {
    grid-column: 1 / -1;
  }
  .hc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .hc-head-end {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }
  .hc-time {
    color: var(--color-text-primary);
    font-variant-numeric: tabular-nums;
  }
  .hc-title {
    margin: 0;
    color: var(--color-text-primary);
  }
  /* The title as the card's opener: button chrome stripped to the text, the
     glyph parked invisible and nudged left until hover/keyboard focus. */
  .hover-card :global(.hc-title-btn) {
    /* A child component's root: the scoped `.hover-card > *` span rule never
       reaches it, so it was auto-placed into the LABEL column (and, being the
       widest thing there, blew that column up to the whole card). Span it
       explicitly, and size-contain it so its unwrapped width never feeds the
       label track. */
    grid-column: 1 / -1;
    contain: inline-size;
    justify-content: space-between;
    width: 100%;
    height: auto;
    padding: 0;
    gap: var(--space-2);
    white-space: normal;
    text-align: left;
    color: var(--color-text-primary);
  }
  .hover-card :global(.hc-title-btn:hover) {
    background: transparent;
    color: var(--color-link);
  }
  .hover-card :global(.hc-title-btn .hc-title) {
    flex: 1 1 auto;
    min-width: 0;
  }
  .hover-card :global(.hc-open-ic) {
    flex: none;
    opacity: 0;
    transform: translateX(calc(-1 * var(--space-1)));
    transition:
      opacity var(--duration-fast) var(--ease-standard),
      transform var(--duration-fast) var(--ease-standard);
  }
  .hover-card :global(.hc-title-btn:hover .hc-open-ic),
  .hover-card :global(.hc-title-btn:focus-visible .hc-open-ic) {
    opacity: 1;
    transform: none;
  }
  /* One label row. Placed AFTER `.hover-card > *` so its subgrid tracks win. */
  .hc-row {
    display: grid;
    grid-template-columns: subgrid;
    grid-column: 1 / -1;
    column-gap: var(--space-3);
    margin: 0;
  }
  .hc-row dt {
    color: var(--color-text-tertiary);
  }
  .hc-row dd {
    margin: 0;
    color: var(--color-text-primary);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .hc-prod {
    display: block;
  }
  .hc-gift {
    color: var(--color-text-secondary);
  }
  /* A nested sub-item: its own caption line under the block's first line. */
  .hc-sub {
    display: block;
    color: var(--color-text-secondary);
  }
  /* Notes are free text: keep the operator's line breaks, clamp the height so a
     long note can never push the actions out of the card. */
  .hc-notes {
    color: var(--color-text-secondary);
    white-space: pre-wrap;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    overflow: hidden;
  }

  .hc-chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  .merge-facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--space-1) var(--space-3);
    margin: 0;
  }
  .merge-facts dd {
    margin: 0;
    color: var(--color-text-primary);
  }
  .merge-keep {
    margin: var(--space-3) 0 0;
  }
  .merge-undo {
    margin: var(--space-2) 0 0;
    color: var(--color-text-secondary);
  }

  /* ONE row (owner ask 2026-09-26): the primary "Open" (and "Charge") keep
     their labels, every status action and Separate are icon buttons with a
     tooltip, so the row never needs to wrap. */
  .hc-actions {
    contain: inline-size;
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--space-2);
  }
  /* The icon hints are CSS-only, drawn INSIDE the card: the card itself is a
     Zag tooltip and Zag keeps one tooltip open at a time, so a nested Tooltip
     primitive closes the card the moment it opens. The route's status icons
     use the same `.hc-act[data-tip]` wrapper through the `actions` snippet. */
  .hc-actions :global(.hc-act) {
    position: relative;
    display: inline-flex;
  }
  .hc-actions :global(.hc-act::after) {
    content: attr(data-tip);
    position: absolute;
    left: 50%;
    bottom: calc(100% + var(--space-1));
    transform: translateX(-50%);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-md);
    background: var(--color-surface-3);
    color: var(--color-text-primary);
    box-shadow: var(--shadow-md);
    font-size: var(--font-size-caption);
    line-height: var(--line-height-body);
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  .hc-actions :global(.hc-act:hover::after),
  .hc-actions :global(.hc-act:focus-within::after) {
    opacity: 1;
    padding-top: var(--space-1);
    border-top: 1px solid var(--color-border);
  }

  /* ── Month grid ─────────────────────────────────────────────────────────
     `.m-weekdays` is the only sticky part; `.m-rows` is the runway and the rows
     leave the flow onto it once measured. */
  .m-weekdays {
    position: sticky;
    top: 0;
    /* Local tier inside `.cal-scroll`'s isolated stacking context, exactly like
       `.col-head` — never a global layer token. */
    z-index: var(--cal-tier-col-head, 1);
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    align-items: center;
    height: var(--cal-head-h, 40px);
    border-bottom: 1px solid var(--color-border);
    /* Opaque: a sticky surface the grid scrolls under (governance). */
    background: var(--color-canvas);
  }
  .m-weekdays span {
    padding: 0 var(--space-2);
    font-size: var(--font-size-caption);
    font-weight: 500;
    color: var(--color-text-secondary);
    text-transform: capitalize;
  }
  .m-rows {
    position: relative;
  }
  .m-row {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    height: var(--cal-month-row, 7.5rem);
  }
  .month.is-runway .m-row {
    position: absolute;
    left: 0;
    right: 0;
    scroll-snap-align: start;
  }
  .m-cell {
    position: relative;
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: hidden;
    border-right: 1px solid var(--color-border);
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-2);
  }
  .m-cell:last-child {
    border-right: none;
  }
  /* Days of the adjacent months stay legible but recede: the label names ONE
     month, so the cells it does not own must not read as part of it. */
  .m-cell.is-outside {
    background: color-mix(in srgb, var(--color-surface-1) 60%, var(--color-canvas));
  }
  .m-cell.is-outside .m-body {
    opacity: 0.6;
  }
  .m-body {
    /* Positioned so it paints — and receives clicks — ABOVE the absolutely
       positioned `.slot-layer` behind it: between two positioned siblings with
       `z-index: auto` tree order decides, and an in-flow body would lose to it.
       The body's OWN dead space (right of the day number, between chips) must
       still reach that layer, so the box is transparent to the pointer and only
       its controls take events — otherwise the top strip of every cell silently
       stops creating appointments. */
    pointer-events: none;
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding: var(--space-0-5);
    overflow: hidden;
  }
  .m-body > :global(*) {
    pointer-events: auto;
  }
  /* Forwarded classes on shared Buttons ⇒ `:global` anchored on the scoped
     `.m-body`, and Button's inner row `<span>` needs its own rule. */
  .m-body :global(.m-num) {
    align-self: flex-start;
    height: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  /* Today: the same accent-tinted pill + accent text the date picker marks its
     own today/selected day with — never a full accent fill. */
  .m-cell.is-today :global(.m-num) {
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    border-radius: var(--radius-full);
    color: var(--color-link);
    font-weight: 700;
  }
  /* Chip = an event block flattened to one line. */
  .m-body :global(.m-chip) {
    display: block;
    width: 100%;
    height: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    border: 1px solid var(--color-border);
    border-left: 3px solid var(--color-accent);
    border-radius: var(--radius-xs);
    background: var(--color-surface-2);
    text-align: left;
  }
  .m-body :global(.m-chip > span) {
    display: flex;
    align-items: baseline;
    gap: var(--space-1);
    width: 100%;
    height: auto;
  }
  .m-body :global(.m-chip:hover) {
    background: var(--color-surface-3);
  }
  /* The block's status ramp and arbitrary-colour tint, repeated for the chip:
     one level = one hue on every surface. Placed after the plain/hover rules so
     equal specificity resolves here, exactly as on `.evt`. */
  .m-body :global(.m-chip.tone-info) {
    background: var(--color-info-surface);
  }
  .m-body :global(.m-chip.tone-warning) {
    background: var(--color-warning-surface);
  }
  .m-body :global(.m-chip.tone-success) {
    background: var(--color-success-surface);
  }
  .m-body :global(.m-chip.tone-error) {
    background: var(--color-danger-surface);
  }
  .m-body :global(.m-chip.has-color),
  .m-body :global(.m-chip.has-color:hover) {
    background: color-mix(
      in srgb,
      var(--evt-c, var(--color-surface-2)) 18%,
      var(--color-surface-2)
    );
  }
  .m-body :global(.m-chip.cancelled),
  .m-body :global(.m-chip.no_show),
  .m-body :global(.m-chip.rejected) {
    opacity: 0.5;
    text-decoration: line-through;
  }
  .m-chip-t {
    flex-shrink: 0;
    font-size: var(--font-size-caption);
    font-weight: 600;
    color: var(--color-text-primary);
    font-variant-numeric: tabular-nums;
  }
  .m-chip-n {
    min-width: 0;
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
  }
  .m-body :global(.m-more) {
    align-self: flex-start;
    height: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    color: var(--color-link);
    font-size: var(--font-size-caption);
  }
  /* Visit badge: the member count at the chip's end, in the caption tone. */
  .m-chip-c {
    flex-shrink: 0;
    margin-left: auto;
    font-size: var(--font-size-caption);
    color: var(--color-text-tertiary);
    font-variant-numeric: tabular-nums;
  }
  /* "N invoiced": the same one-line chip recipe, in the success tone the
     week view's ticket boxes carry (one level = one hue on every surface). */
  .m-body :global(.m-inv) {
    display: flex;
    width: 100%;
    height: auto;
    min-height: 0;
    padding: 0 var(--space-1);
    gap: var(--space-1);
    justify-content: flex-start;
    border: 1px solid var(--color-success-border);
    border-radius: var(--radius-xs);
    background: var(--color-success-surface);
    color: var(--color-success-fg);
    font-size: var(--font-size-caption);
  }
  /* The refusal hint takes the chips' slot: a dashed accent box, the same
     language as the track's drop ghost ("this is where a drop would go"),
     with the one action that leads somewhere. */
  .m-hint-wrap {
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
    border: 1px dashed var(--color-accent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  }
  .m-body :global(.m-hint) {
    height: auto;
    min-height: var(--control-height-touch);
    white-space: normal;
    text-align: center;
    color: var(--color-link);
    font-size: var(--font-size-caption);
  }
  .m-visit-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  /* Date picker — a small month grid inside the toolbar's Popover. */
  .date-picker {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-2);
    width: 17rem;
  }
  .dp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .dp-month {
    font-weight: 600;
    font-size: var(--font-size-body);
    text-transform: capitalize;
  }
  .dp-weekdays,
  .dp-grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
  }
  .dp-weekdays span {
    text-align: center;
    font-size: var(--font-size-caption);
    color: var(--color-text-tertiary);
    text-transform: capitalize;
  }
  .date-picker :global(.dp-day) {
    aspect-ratio: 1;
    padding: 0;
    color: var(--color-text-primary);
    font-variant-numeric: tabular-nums;
  }
  .date-picker :global(.dp-day.is-muted) {
    color: var(--color-text-tertiary);
  }
  .date-picker :global(.dp-day.is-today) {
    font-weight: 700;
    color: var(--color-link);
  }
  .date-picker :global(.dp-day.is-selected) {
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    border-radius: var(--radius-sm);
  }
</style>
