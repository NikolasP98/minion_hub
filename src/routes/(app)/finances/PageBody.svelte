<script lang="ts">
  import { revenueBandValues } from '$lib/finance/revenue-metrics';
  import { appLocale } from '$lib/utils/format';
  import { goto } from '$lib/navigation';
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import * as m from '$lib/paraglide/messages';
  import { Wallet } from 'lucide-svelte';
  import { iconSizes, PageHeader, Skeleton, EmptyState } from '$lib/components/ui';
  import SegmentedControl from '$lib/components/ui/SegmentedControl.svelte';
  import DateRangeControls from '$lib/components/dashboard/DateRangeControls.svelte';
  import type { Period as DatePeriod } from '$lib/components/dashboard/date-range';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import Chart from '$lib/components/charts/Chart.svelte';
  import EditableGrid from '$lib/components/dashboard/EditableGrid.svelte';
  import { isAdmin } from '$lib/state/features/user.svelte';
  import { canAct } from '$lib/access/can.svelte';
  import { chartColors } from '$lib/utils/chart-colors';
  import { locale } from '$lib/state/ui/locale.svelte';
  import type { EChartsOption } from 'echarts';

  type PageData = Granted<LoadedPageData['finance']>;
  let { data }: { data: PageData } = $props();

  // Theme-resolved colors (ECharts can't read CSS var() in series colors).
  const c = $derived(chartColors());

  // Localized bucket label: month → "MMM yyyy", day/week → "dd MMM yyyy".
  // The day-first pattern is fixed by request; only the month NAME is localized
  // (toLocaleDateString would otherwise reorder parts per locale, e.g. en → "May 20").
  // Bucket values are UTC YYYY-MM-DD; read in UTC so the day doesn't shift.
  function fmtBucket(iso: string): string {
    const d = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return iso;
    const mon = d.toLocaleDateString(locale.current, { month: 'short', timeZone: 'UTC' });
    const year = d.getUTCFullYear();
    if (bucket === 'month') return `${mon} ${year}`;
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${day} ${mon} ${year}`;
  }

  // svelte-ignore state_referenced_locally
  let fromDate = $state(data.period.from ? data.period.from.slice(0, 10) : '');
  // svelte-ignore state_referenced_locally
  let toDate = $state(data.period.to ? data.period.to.slice(0, 10) : '');
  // svelte-ignore state_referenced_locally
  let bucket = $state(data.period.bucket);

  let mode = $state<'period' | 'cumulative'>('period');
  let prodMode = $state<'revenue' | 'qty'>('revenue');

  // Which revenue-chart bands are hidden (keyed by localized series name). Taxes
  // and operational cost are REALIZED deductions: while visible they carve out of
  // the net-revenue band (revenue shrinks); hiding one lets net absorb it back.
  // Discount/void are UNREALIZED ("could've been"), stacked on top — no effect on net.
  let hiddenBands = $state<Record<string, boolean>>({});
  // Net band has a dynamic name (netName), so track its visibility with a stable
  // flag rather than a name key that shifts as deductions toggle.
  let netHidden = $state(false);
  function onLegendToggle(p: { name: string; selected: Record<string, boolean> }) {
    netHidden = p.selected['net-band'] === false; // net keyed by its stable id
    hiddenBands = Object.fromEntries(Object.entries(p.selected).map(([k, v]) => [k, !v]));
  }

  function navigate(f: string, t: string, b: string) {
    const p = new URLSearchParams();
    if (f && t) {
      p.set('from', f);
      p.set('to', t);
    } else {
      // Open range (either bound cleared / "All time") → server all-time.
      p.set('range', 'all');
    }
    p.set('bucket', b);
    goto(`/finances?${p}`, { keepFocus: true, noScroll: true });
  }

  // Finances supports day/week/month buckets (no year). The shared date controls
  // pre-fill from/to, expose quick + extended ranges, and smart-disable periods.
  const FIN_PERIODS: DatePeriod[] = ['day', 'week', 'month'];
  function onRangeChange(v: { from: string; to: string; period: DatePeriod }) {
    fromDate = v.from;
    toDate = v.to;
    bucket = v.period as 'day' | 'week' | 'month';
    navigate(v.from, v.to, bucket);
  }

  type FinData = Awaited<PageData['streamed']['data']>;

  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

  // Everything below depends on the resolved (streamed) finance data — built
  // once per `{:then d}` render rather than as top-level $derived (the raw
  // promise isn't a value to derive from). Stays reactive to mode/prodMode/
  // hiddenBands/netHidden/c since those $state/derived reads happen inside
  // the call, evaluated live in the template's {@const}.
  function buildView(d: FinData) {
    const s = d.summary;

    function formatMoney(val: number): string {
      try {
        return val.toLocaleString(appLocale(), {
          style: 'currency',
          currency: s.currency || 'PEN',
          maximumFractionDigits: 0,
        });
      } catch {
        return `${s.currency || 'S/'} ${Math.round(val).toLocaleString(appLocale())}`;
      }
    }

    // Compact money for crowded value axes (e.g. horizontal bar charts) so labels
    // like "S/ 10,000" don't overlap. Tooltips still use the full formatMoney.
    function moneyShort(val: number): string {
      const cur = !s.currency || s.currency === 'PEN' ? 'S/' : s.currency;
      const a = Math.abs(val);
      if (a >= 1_000_000) return `${cur} ${(val / 1_000_000).toFixed(a % 1_000_000 ? 1 : 0)}M`;
      if (a >= 1_000) return `${cur} ${Math.round(val / 1000)}k`;
      return `${cur} ${Math.round(val)}`;
    }

    const periodGrowth = (() => {
      const series = d.series;
      if (series.length < 2) return null;
      const curr = series[series.length - 1].revenue;
      const prev = series[series.length - 2].revenue;
      return prev > 0 ? ((curr - prev) / prev) * 100 : null;
    })();

    // Localized band names double as ECharts series ids + legend/hidden-map keys.
    const bandNames = {
      tax: m.fin_chart_tax(),
      op: m.fin_chart_op_cost(),
      discount: m.fin_chart_discount(),
      void: m.fin_chart_void(),
    };
    // A deduction is "active" only when its band is visible.
    const taxActive = !hiddenBands[bandNames.tax];
    const showSensitive = !s.sensitiveMasked;
    const opActive = showSensitive && !hiddenBands[bandNames.op];
    // Stable series identity for the net band (so ECharts morphs it vertically on
    // toggle instead of re-introing). The dynamic label is applied via legend.formatter.
    const netId = 'net-band';
    // Net-band label names only the deductions actually folded into it.
    const netName =
      taxActive && opActive
        ? m.fin_chart_net_after()
        : taxActive
          ? m.fin_chart_net_after_tax()
          : opActive
            ? m.fin_chart_net_after_cost()
            : m.fin_chart_net();

    const revenueOpts = (() => {
      const L = bandNames;
      const xData = d.series.map((r) => fmtBucket(r.bucket));
      const pick = (sel: (r: (typeof d.series)[number]) => number) => {
        if (mode !== 'cumulative') return d.series.map(sel);
        let sum = 0;
        return d.series.map((r) => (sum += sel(r)));
      };
      // Signed periods and cumulative losses use the same deduction rule as
      // the summary. Hiding a band adds back only that deduction.
      const netData = revenueBandValues(d.series, {
        tax: taxActive,
        cost: opActive,
        cumulative: mode === 'cumulative',
      });
      const taxData = pick((r) => r.tax);
      const opCostData = pick((r) => r.opCost);
      const discountData = pick((r) => r.discount);
      const voidData = pick((r) => r.voided);
      const area = (color: string) => ({
        name: '',
        type: 'line' as const,
        stack: 'total',
        areaStyle: { color, opacity: 0.85 },
        lineStyle: { width: 1 },
        itemStyle: { color },
        symbol: 'circle',
        symbolSize: 4,
        smooth: true,
      });
      const series = [
        { ...area(c.warning), name: L.tax, data: taxData },
        ...(showSensitive ? [{ ...area(c.purple), name: L.op, data: opCostData }] : []),
        { ...area(c.info), name: netId, data: netData },
        ...(showSensitive ? [{ ...area(c.success), name: L.discount, data: discountData }] : []),
        { ...area(c.destructive), name: L.void, data: voidData },
      ];
      return {
        grid: { left: 8, right: 18, top: 16, bottom: 30, containLabel: true },
        tooltip: {
          trigger: 'axis',
          formatter: (params) => {
            const arr = (Array.isArray(params) ? params : [params]) as Array<{
              marker?: string;
              seriesName?: string;
              value?: unknown;
              axisValueLabel?: string;
            }>;
            const head = arr[0]?.axisValueLabel ?? '';
            const body = arr
              .map(
                (p) =>
                  `${p.marker ?? ''}${p.seriesName === netId ? netName : (p.seriesName ?? '')}: ${formatMoney(Number(p.value ?? 0))}`,
              )
              .join('<br/>');
            return `${head}<br/>${body}`;
          },
        },
        legend: {
          // Order = bottom→top of the stack. All bands (net included) are toggleable.
          // Net uses a stable id; formatter renders its dynamic label.
          data: series.map(({ name }) => name),
          bottom: 0,
          formatter: (name: string) => (name === netId ? netName : name),
          selected: {
            [L.tax]: taxActive,
            [L.op]: opActive,
            [netId]: !netHidden,
            [L.discount]: !hiddenBands[L.discount],
            [L.void]: !hiddenBands[L.void],
          },
        },
        xAxis: { type: 'category', data: xData, axisLabel: { hideOverlap: true } },
        yAxis: { type: 'value', axisLabel: { formatter: (v: number) => formatMoney(v) } },
        series,
      } satisfies EChartsOption;
    })();

    const avgTicketOpts = {
      grid: { left: 8, right: 18, top: 16, bottom: 24, containLabel: true },
      tooltip: { trigger: 'axis', valueFormatter: (v) => formatMoney(Number(v)) },
      xAxis: {
        type: 'category',
        data: d.series.map((r) => fmtBucket(r.bucket)),
        axisLabel: { hideOverlap: true },
      },
      yAxis: { type: 'value', axisLabel: { formatter: (v: number) => formatMoney(v) } },
      series: [
        {
          name: m.fin_chart_avg_ticket(),
          type: 'line',
          data: d.series.map((r) => (r.invoices > 0 ? Math.round(r.revenue / r.invoices) : 0)),
          smooth: true,
        },
      ],
    } satisfies EChartsOption;

    const topProductsOpts = (() => {
      const showRevenue = !s.sensitiveMasked && prodMode === 'revenue';
      const productValue = (p: FinData['products'][number]) =>
        showRevenue ? (p.revenue ?? 0) : p.qty;
      const sorted = [...d.products].sort((a, b) => productValue(b) - productValue(a)).slice(0, 12);
      const fmt = (v: number) =>
        showRevenue ? formatMoney(v) : Math.round(v).toLocaleString(appLocale());
      const fmtAxis = (v: number) =>
        showRevenue ? moneyShort(v) : Math.round(v).toLocaleString(appLocale());
      return {
        grid: { left: 8, right: 24, top: 16, bottom: 24, containLabel: true },
        tooltip: { trigger: 'axis', valueFormatter: (v) => fmt(Number(v)) },
        // Items on Y, amount on X (horizontal bars), highest at top.
        yAxis: {
          type: 'category',
          data: sorted.map((p) => p.name ?? p.code ?? '—'),
          inverse: true,
        },
        xAxis: {
          type: 'value',
          axisLabel: { formatter: (v: number) => fmtAxis(v), hideOverlap: true },
        },
        series: [
          {
            type: 'bar',
            data: sorted.map((p) => (showRevenue ? Math.round(productValue(p)) : productValue(p))),
          },
        ],
      } satisfies EChartsOption;
    })();

    const topClientsOpts = (() => {
      const sorted = [...d.clients].sort((a, b) => b.revenue - a.revenue).slice(0, 10);
      return {
        grid: { left: 8, right: 24, top: 16, bottom: 24, containLabel: true },
        tooltip: { trigger: 'axis', valueFormatter: (v) => formatMoney(Number(v)) },
        yAxis: {
          type: 'category',
          data: sorted.map((c) => c.name ?? c.docNumber ?? '—'),
          inverse: true,
        },
        xAxis: {
          type: 'value',
          axisLabel: { formatter: (v: number) => moneyShort(v), hideOverlap: true },
        },
        series: [{ type: 'bar', data: sorted.map((c) => Math.round(c.revenue)) }],
      } satisfies EChartsOption;
    })();

    // KPI cards rendered by the editable grid (id-keyed).
    const kpis = [
      // Revenue composition: billed → −taxes → −COGS → = net revenue (margin).
      { id: 'k-net', label: m.fin_kpi_revenue(), value: formatMoney(s.totalNet) },
      ...(s.sensitiveMasked
        ? []
        : [
            { id: 'k-net-after', label: m.fin_kpi_net_revenue(), value: formatMoney(s.netRevenue) },
            { id: 'k-margin', label: m.fin_kpi_margin_rate(), value: pct(s.marginRate) },
            { id: 'k-cogs', label: m.fin_kpi_cogs(), value: formatMoney(s.totalCogs) },
          ]),
      { id: 'k-tax-rate', label: m.fin_kpi_tax_rate(), value: pct(s.taxRate) },
      { id: 'k-avg', label: m.fin_kpi_avg_ticket(), value: formatMoney(s.avgTicket) },
      {
        id: 'k-invoices',
        label: m.fin_kpi_invoices(),
        value: s.invoiceCount.toLocaleString(appLocale()),
      },
      {
        id: 'k-clients',
        label: m.fin_kpi_unique_clients(),
        value: s.uniqueClients.toLocaleString(appLocale()),
      },
      {
        id: 'k-newclients',
        label: m.fin_kpi_new_clients(),
        value: s.newClients.toLocaleString(appLocale()),
      },
      ...(s.sensitiveMasked
        ? []
        : [
            {
              id: 'k-discount',
              label: m.fin_kpi_discount_rate(),
              value: pct(s.discountRate),
              href: '/finances/invoices?discounted=1',
            },
          ]),
      {
        id: 'k-growth',
        label: m.fin_kpi_growth(),
        value:
          periodGrowth !== null
            ? `${periodGrowth >= 0 ? '+' : ''}${periodGrowth.toFixed(1)}%`
            : '—',
      },
      {
        id: 'k-void',
        label: m.fin_kpi_void_rate(),
        value: `${(s.voidRate * 100).toFixed(1)}%`,
        href: '/finances/invoices?status=void',
      },
    ];
    const kpiById = new Map(kpis.map((k) => [k.id, k]));

    // Grid items: 8 KPIs (3×2) then the four charts. Order/spans are user-editable
    // and persisted (localStorage personal + org default). Chart heights are sized
    // to roughly match their default span so the plot fills the cell.
    // ponytail: fixed chart px-heights; vertical resize sets the floor, not the chart
    // height (EditableGrid rows are minmax(row, auto) — no definite height to fill).
    const items = [
      ...kpis.map((k) => ({ id: k.id, label: k.label, w: 3, h: 2 })),
      { id: 'revenue', w: 12, h: 6 },
      { id: 'avgticket', w: 12, h: 5 },
      { id: 'products', w: 6, h: 6 },
      { id: 'clients', w: 6, h: 6 },
    ];

    return { d, s, kpiById, items, revenueOpts, avgTicketOpts, topProductsOpts, topClientsOpts };
  }
  type View = ReturnType<typeof buildView>;
</script>

<svelte:head><title>{m.nav_finance()}</title></svelte:head>

<!-- Period controls — shared between the empty state and the grid toolbar. -->
{#snippet periodControls()}
  <DateRangeControls
    from={fromDate}
    to={toDate}
    period={bucket}
    periods={FIN_PERIODS}
    dataMin={data.dataSpan?.min ?? ''}
    dataMax={data.dataSpan?.max ?? ''}
    timeZone={data.timeZone}
    storageKey="finances"
    onChange={onRangeChange}
  />
{/snippet}

<!-- One snippet keyed by item id — EditableGrid renders each cell by id. -->
{#snippet cellBody(id: string, view: View)}
  {@const { kpiById, revenueOpts, avgTicketOpts, topProductsOpts, topClientsOpts } = view}
  {#if id.startsWith('k-')}
    {@const k = kpiById.get(id)}
    {#if k}
      {@const href = 'href' in k ? k.href : undefined}
      {#if href}
        <a class="kpi kpi-link" {href}>
          <div class="kpi-val">{k.value}</div>
          <div class="kpi-label">{k.label}</div>
        </a>
      {:else}
        <div class="kpi">
          <div class="kpi-val">{k.value}</div>
          <div class="kpi-label">{k.label}</div>
        </div>
      {/if}
    {/if}
  {:else if id === 'revenue'}
    <div class="card">
      <div class="card-h-row">
        <span class="card-h">{m.fin_chart_revenue_area()}</span>
        <SegmentedControl
          items={[
            { value: 'period', label: m.fin_toggle_period() },
            { value: 'cumulative', label: m.fin_toggle_cumulative() },
          ]}
          value={mode}
          aria-label={m.fin_chart_revenue_area()}
          onValueChange={(v) => (mode = v as 'period' | 'cumulative')}
        />
      </div>
      <Chart
        options={revenueOpts}
        height="330px"
        {onLegendToggle}
        notMergeUpdate={view.s.sensitiveMasked}
        ariaLabel={m.fin_chart_revenue_area()}
      />
      {#if !view.s.sensitiveMasked}
        <p class="chart-note">{m.fin_chart_deduct_note()}</p>
      {/if}
    </div>
  {:else if id === 'avgticket'}
    <div class="card">
      <div class="card-h">{m.fin_chart_avg_ticket()}</div>
      <Chart options={avgTicketOpts} height="270px" ariaLabel={m.fin_chart_avg_ticket()} />
    </div>
  {:else if id === 'products'}
    <div class="card">
      <div class="card-h-row">
        <span class="card-h">{m.fin_chart_top_products()}</span>
        {#if !view.s.sensitiveMasked}
          <SegmentedControl
            items={[
              { value: 'revenue', label: m.fin_toggle_revenue() },
              { value: 'qty', label: m.fin_toggle_qty() },
            ]}
            value={prodMode}
            aria-label={m.fin_chart_top_products()}
            onValueChange={(v) => (prodMode = v as 'revenue' | 'qty')}
          />
        {:else}
          <span class="t-caption">{m.fin_toggle_qty()}</span>
        {/if}
      </div>
      <Chart options={topProductsOpts} height="330px" ariaLabel={m.fin_chart_top_products()} />
    </div>
  {:else if id === 'clients'}
    <div class="card">
      <div class="card-h">{m.fin_chart_top_clients()}</div>
      <Chart options={topClientsOpts} height="330px" ariaLabel={m.fin_chart_top_clients()} />
    </div>
  {/if}
{/snippet}

<PageShell archetype="dashboard" scroll="region" labelledBy="finances-title">
  <PageHeader
    documentTitle={false}
    titleId="finances-title"
    title={m.nav_finance()}
    subtitle={m.fin_dashboard_subtitle()}
  >
    {#snippet leading()}<Wallet size={iconSizes.md} class="text-link shrink-0" />{/snippet}
  </PageHeader>

  <!-- Full-width scroller so the scrollbar hugs the screen edge; content padded. -->
  <PageBody padding="compact" scroll="region">
    <div class="w-full max-w-6xl mx-auto">
      <!-- Period controls paint instantly, independent of the streamed data. -->
      {@render periodControls()}

      {#await data.streamed.data}
        <div class="skel-grid">
          {#each { length: 8 } as _, i (i)}
            <Skeleton height="4.5rem" rounded="rounded-lg" />
          {/each}
          <div class="skel-wide"><Skeleton height="16rem" rounded="rounded-lg" /></div>
          <div class="skel-wide"><Skeleton height="14rem" rounded="rounded-lg" /></div>
          <Skeleton height="16rem" rounded="rounded-lg" />
          <Skeleton height="16rem" rounded="rounded-lg" />
        </div>
      {:then d}
        {#if !d.hasData}
          <p class="t-caption mt-4">{m.fin_empty()}</p>
        {:else}
          {@const view = buildView(d)}
          <EditableGrid
            getItemLabel={(key) =>
              (
                ({
                  revenue: m.fin_chart_revenue_area(),
                  avgticket: m.fin_chart_avg_ticket(),
                  products: m.fin_chart_top_products(),
                  clients: m.fin_chart_top_clients(),
                }) as Record<string, string>
              )[key] ??
              view.kpiById.get(key)?.label ??
              m.design_card_label({ position: 1 })}
            id="finances-dashboard-v2"
            items={view.items}
            cols={12}
            rowHeight={56}
            canSetDefault={isAdmin.value}
            readonly={!canAct('finance', 'edit')}
          >
            {#snippet cell(id)}{@render cellBody(id, view)}{/snippet}
          </EditableGrid>
        {/if}
      {:catch}
        <EmptyState title="Couldn't load finance dashboard data" icon={Wallet} compact />
      {/await}
    </div>
  </PageBody>
</PageShell>

<style>
  /* loading skeleton — rough shape of the KPI row + chart cards below */
  .skel-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: var(--space-3, 12px);
    margin-top: var(--space-3, 12px);
  }
  .skel-wide {
    grid-column: 1 / -1;
  }
  .kpi {
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: var(--space-3, 12px) var(--space-4, 16px);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    background: var(--color-card);
    height: 100%;
  }
  .kpi-link {
    text-decoration: none;
    color: inherit;
    transition:
      border-color var(--duration-fast),
      background var(--duration-fast);
    cursor: pointer;
  }
  .kpi-link:hover {
    border-color: var(--color-accent);
    background: color-mix(in srgb, var(--color-accent) 6%, var(--color-card));
  }
  .kpi-val {
    font-size: var(--font-size-display, 28px);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .kpi-label {
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
    margin-top: var(--space-1, 4px);
  }
  .card {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    background: var(--color-card);
    padding: var(--space-3, 12px) var(--space-4, 16px);
  }
  .card-h {
    font-size: var(--font-size-caption, 12px);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--color-muted-foreground);
    margin-bottom: var(--space-3, 12px);
    display: block;
  }
  .card-h-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--space-3, 12px);
  }
  .card-h-row .card-h {
    margin-bottom: 0;
  }
  .chart-note {
    margin: var(--space-2, 8px) 0 0;
    font-size: var(--font-size-caption, 12px);
    color: var(--color-muted-foreground);
    text-align: center;
  }
</style>
