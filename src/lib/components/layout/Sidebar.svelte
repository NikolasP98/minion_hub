<script lang="ts">
  import HubWordmark from './HubWordmark.svelte';
  import { getBranding } from '$lib/branding.svelte';
  import { createModuleNavigation } from '$lib/shell/module-navigation';
  const moduleNavigation = createModuleNavigation();
  import { utilityLinks, hasVisibleSectionItems } from './utility-links';
  import { canonicalPath } from '$lib/canonical-path';
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { PanelLeftClose, ChevronDown, ChevronRight, Star } from 'lucide-svelte';
  import NavIcon from './NavIcon.svelte';
  import { Button, Tooltip, iconSizes } from '$lib/components/ui';
  import { navConfig } from '$lib/nav/nav-config.svelte';
  import { canEditNav, canEditAccess } from '$lib/nav/nav-edit.svelte';
  import NavContextMenu from './NavContextMenu.svelte';
  import { getNavSections, type Section, type SectionItem } from './sections';
  import { readNavOrder, bySavedOrder, type NavOrder } from './nav-order';
  import SidebarUtilities from './SidebarUtilities.svelte';
  import OrgPicker from './OrgPicker.svelte';
  import ModuleSwitcher from './ModuleSwitcher.svelte';
  import SettingsNav from '$lib/components/settings/SettingsNav.svelte';
  import SettingsLayerHeader from '$lib/components/settings/SettingsLayerHeader.svelte';
  import { settingsLayer } from '$lib/nav/settings-layer.svelte';
  import PersonalSidebar from '$lib/components/navigation/PersonalSidebar.svelte';
  import { navMode } from '$lib/state/ui/nav-mode.svelte';
  import { pluginNavState } from '$lib/state/plugin-nav.svelte';
  import { gw } from '$lib/state/gateway/gateway-data.svelte';
  import { hostsState } from '$lib/state/features/hosts.svelte';
  import { gatewayVersionLabel } from './gateway-version-label';
  import { canViewPath } from '$lib/access/can.svelte';
  import { persistScroll } from '$lib/actions/persist-scroll';
  import * as m from '$lib/paraglide/messages';
  import FinanceSyncBadge from '$lib/components/finance/FinanceSyncBadge.svelte';
  import { financeSync } from '$lib/state/features/finance-sync.svelte';
  import ProgressBar from '$lib/components/ui/ProgressBar.svelte';
  import { tryUseActions } from '$lib/services/actions/context';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { loadingIndicator } from '$lib/state/ui/loading-indicator.svelte';
  // Version of the connected gateway beside the brand, green on the dev
  // channel. Same channel source as ProfileMenu's Build channel row.
  const serverVersion = $derived(
    gatewayVersionLabel(
      gw.hello?.server?.version,
      hostsState.activeChannel ?? hostsState.channels[0]?.channel ?? null,
      conn.connected,
    ),
  );
  // THE global busy signal (owner 2026-10-10: one subtle indicator; owner
  // 2026-10-23: on the section icon or the header divider, per Appearance —
  // spec 038). Fed by the action runtime (navigation + registered foreground
  // actions) and the gateway reconnect. GlobalActivity owns the live region,
  // so every visual here stays aria-hidden.
  const actions = tryUseActions();
  const busy = $derived(Boolean(actions?.indicatorVisible || conn.connecting));
  const placement = $derived(loadingIndicator.placement);

  // Pass per-org enabled map so the derive re-runs when a plugin is toggled —
  // disabled-for-org plugin items render dimmed, reactively, with no reload.
  // getNavSections composes static + dynamic sections kind-aware (personal
  // orgs get the R2 regrouping); Topbar's mobile hamburger uses the same call.
  const navSections = $derived.by<Section[]>(() => {
    const cfg = navConfig();
    const base = getNavSections(
      page.data.activeOrgKind,
      pluginNavState.controlCenters,
      pluginNavState.enabledByPluginId,
      cfg,
    );
    if (!canEditNav() && !canEditAccess()) return base;
    // Admins see a section they just created (no pages yet) so they can fill it.
    const have = new Set(base.map((s) => String(s.id)));
    const empty = cfg.sections
      .filter((s) => !s.hidden && !have.has(`custom:${s.id}`))
      .map((s): Section => ({ id: `custom:${s.id}`, label: s.label, tone: 'accent', items: [] }));
    return [...base, ...empty];
  });

  // Module mode (ERPNext-style): the sidebar lists ONE module's pages instead
  // of every section. Default per role — see `navMode`.
  const moduleMode = $derived(navMode.isModule);
  const moduleItems = $derived(navMode.activeModule?.items ?? []);
  const isSettings = $derived(settingsLayer.isOpen);
  const topItems = $derived(
    utilityLinks((href) => !moduleMode && canViewPath(href), page.data.qaLoansLink),
  );

  // The user's chosen landing page (right-click → Set as home). Falls back to
  // /home. Stored per-user in Supabase prefs (section "landingPage").
  const currentHome = $derived(
    ((page.data as { preferences?: { preferences?: Record<string, unknown> } })?.preferences
      ?.preferences?.landingPage as string | undefined) ?? '/home',
  );

  // Two responsive tiers:
  //   <md  : sidebar hidden — the mobile hamburger (Topbar) takes over.
  //   md+  : honors the user's collapse preference (expanded 224px / mini 56px).
  let preferredCollapsed = $state(false);
  const collapsed = $derived(preferredCollapsed && !isSettings);
  let isMd = $state(true);
  onMount(() => {
    navMode.hydrate();
    preferredCollapsed = localStorage.getItem('hub-sidebar-collapsed') === '1';
    const mq = window.matchMedia('(min-width: 48rem)');
    const sync = () => (isMd = mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => {
      mq.removeEventListener('change', sync);
    };
  });
  function toggle() {
    preferredCollapsed = !preferredCollapsed;
    localStorage.setItem('hub-sidebar-collapsed', preferredCollapsed ? '1' : '0');
  }

  // Labels hidden (so tooltips earn their keep) whenever not md+ expanded.
  const showTooltips = $derived(collapsed || !isMd);
  const widthCls = $derived(collapsed ? 'w-14' : 'w-14 md:w-[224px]');
  const labelCls = $derived(collapsed ? 'hidden' : 'hidden md:inline');
  const headCls = $derived(collapsed ? 'hidden' : 'hidden md:block');
  const rowJustify = $derived(collapsed ? 'justify-center' : 'justify-center md:justify-start');

  // Active-state resolver: archetype roster filters are query-aware.
  function isActive(item: SectionItem): boolean {
    return item.activeWhen
      ? item.activeWhen(page.url)
      : item.matcher(canonicalPath(page.url.pathname));
  }

  // Collapsible subsection state (Customer Support → Channels). Default open.
  let collapsedSubs = $state<Record<string, boolean>>({});
  function toggleSub(id: string) {
    collapsedSubs = { ...collapsedSubs, [id]: !collapsedSubs[id] };
  }

  // ── Drag-and-drop nav reordering ─────────────────────────────────────────
  // Items reorder within their own group; groups (sections) reorder across the
  // whole sidebar. Order is stored per-user in Supabase prefs (section
  // "navOrder") and applied at render as a sort key — unknown/new sections and
  // items sort last (Infinity), so nav additions gracefully append.
  // ponytail: native HTML5 DnD, no lib; desktop-only (sidebar is hidden <md).
  // Apply logic (read + sort) is shared with the mobile menu via ./nav-order.
  const savedNav: NavOrder = readNavOrder(page.data);
  let sectionOrder = $state<string[]>(savedNav.sections ?? []);
  let itemOrder = $state<Record<string, string[]>>(savedNav.items ?? {});

  type DragState =
    | { type: 'item'; sectionId: string; href: string }
    | { type: 'section'; sectionId: string }
    | null;
  let drag = $state<DragState>(null);
  const reorderable = $derived(!collapsed && isMd);

  const orderedSections = $derived(bySavedOrder(navSections, (s) => String(s.id), sectionOrder));
  function orderedItems(section: Section): SectionItem[] {
    return bySavedOrder(section.items, (i) => i.href, itemOrder[String(section.id)] ?? []);
  }

  // Seed the mutable order arrays from the current display order the first time
  // a drag starts, reconciling in any items/sections not yet tracked (new nav).
  function seedSections() {
    const ids = navSections.map((s) => String(s.id));
    sectionOrder = [
      ...sectionOrder.filter((id) => ids.includes(id)),
      ...ids.filter((id) => !sectionOrder.includes(id)),
    ];
  }
  function seedItems(section: Section, visibleHrefs: string[]) {
    const id = String(section.id);
    const cur = itemOrder[id] ?? [];
    itemOrder = {
      ...itemOrder,
      [id]: [
        ...cur.filter((h) => visibleHrefs.includes(h)),
        ...visibleHrefs.filter((h) => !cur.includes(h)),
      ],
    };
  }

  function move(arr: string[], from: string, to: string, after: boolean): string[] {
    const next = arr.filter((x) => x !== from);
    const ti = next.indexOf(to);
    if (ti < 0) return arr;
    next.splice(ti + (after ? 1 : 0), 0, from);
    return next.join('\n') === arr.join('\n') ? arr : next;
  }
  // Below the target's vertical midpoint → drop after it, else before.
  function isAfter(e: DragEvent): boolean {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  }

  function startItemDrag(e: DragEvent, section: Section, href: string, visibleHrefs: string[]) {
    drag = { type: 'item', sectionId: String(section.id), href };
    e.dataTransfer?.setData('text/plain', href); // Firefox requires a payload
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    seedItems(section, visibleHrefs);
  }
  function onItemDragOver(e: DragEvent, sectionId: string, targetHref: string) {
    if (drag?.type !== 'item' || drag.sectionId !== sectionId) return; // same group only
    e.preventDefault();
    if (targetHref === drag.href) return;
    itemOrder = {
      ...itemOrder,
      [sectionId]: move(itemOrder[sectionId] ?? [], drag.href, targetHref, isAfter(e)),
    };
  }
  function startSectionDrag(e: DragEvent, sectionId: string) {
    drag = { type: 'section', sectionId };
    e.dataTransfer?.setData('text/plain', sectionId);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    seedSections();
  }
  function onSectionDragOver(e: DragEvent, targetId: string) {
    if (drag?.type !== 'section') return;
    e.preventDefault();
    if (targetId === drag.sectionId) return;
    sectionOrder = move(sectionOrder, drag.sectionId, targetId, isAfter(e));
  }
  async function endDrag() {
    if (!drag) return;
    drag = null;
    try {
      await fetch('/api/me/preferences/navOrder', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: { sections: sectionOrder, items: itemOrder } }),
      });
    } catch {
      /* best-effort; local order already applied */
    }
  }
</script>

<aside
  class="surface-1 hidden md:flex flex-col shrink-0 {widthCls} h-full border-r border-[var(--hairline)] transition-[width] duration-[var(--duration-normal)] ease-[var(--ease-standard)] z-[var(--layer-navigation,20)] {collapsed
    ? 'is-collapsed'
    : ''}"
  aria-label={m.nav_primaryAria()}
>
  {#if collapsed}
    <span class="sr-only">{getBranding().fullName}</span>
  {/if}
  <!-- Module switcher (ERPNext-style) + hover-revealed collapse toggle -->
  <div class="shrink-0 px-2 pt-3 pb-2 flex flex-col gap-2">
    <div class="flex items-center gap-1">
      <div class="min-w-0 flex-1">
        {#if isSettings}
          <SettingsLayerHeader busy={busy && placement === 'icon-ring'} />
        {:else}
          <ModuleSwitcher
            collapsed={collapsed || !isMd}
            onExpand={toggle}
            busy={busy && placement === 'icon-ring'}
          />
        {/if}
      </div>
      {#if !collapsed && !isSettings}
        <Tooltip
          label={m.nav_collapseSidebar()}
          id="nav-tip-collapse"
          placement="right"
          openDelay={150}
          asChild
        >
          {#snippet children(trigger)}
            <Button
              variant="ghost"
              size="xs"
              type="button"
              {...trigger}
              onclick={toggle}
              class="collapse-btn hidden md:inline-flex text-muted-foreground"
              aria-label={m.nav_collapseSidebar()}
            >
              <PanelLeftClose size={iconSizes.md} class="shrink-0" />
            </Button>
          {/snippet}
        </Tooltip>
      {/if}
    </div>
    {#if !isSettings}
      <div class={collapsed ? 'hidden' : 'hidden md:block'}>
        <OrgPicker />
      </div>
    {/if}
  </div>
  {#if busy && placement === 'divider-bar'}
    <div class="divider-bar mx-2" aria-hidden="true">
      <ProgressBar value={null} size="xs" ariaLabel={m.common_loading()} />
    </div>
  {:else}
    <div class="h-px bg-[var(--hairline)] mx-2 mb-1"></div>
  {/if}

  <!-- Top utility row: Reliability + Marketplace. Active item expands inline.
       Hidden in module mode — those surfaces are the Platform module there. -->
  {#if topItems.length && !isSettings}
    <div class="top-row {collapsed ? 'is-collapsed' : ''}">
      {#each topItems as t (t.href)}
        {@const active = canonicalPath(page.url.pathname).startsWith(t.href)}
        {@const showLabel = !collapsed && isMd && active}
        <NavContextMenu
          compact={collapsed}
          showMore={false}
          kind="item"
          href={t.href}
          label={t.label}
        >
          <Tooltip
            label={t.label}
            id={`nav-tip-top-${t.href}`}
            placement="bottom"
            disabled={showLabel}
            openDelay={150}
            asChild
          >
            {#snippet children(trigger)}
              {@const Icon = t.icon}
              <a
                use:moduleNavigation.link
                href={t.href}
                {...trigger}
                class="top-pill {active ? 'active' : ''} {showLabel ? 'grow' : ''}"
                aria-label={t.label}
                aria-current={active ? 'page' : undefined}
              >
                <Icon size={18} class="shrink-0" />
                <span class="top-label {showLabel ? 'show' : ''}">{t.label}</span>
              </a>
            {/snippet}
          </Tooltip>
        </NavContextMenu>
      {/each}
    </div>
    <div class="h-px bg-[var(--hairline)] my-1.5 mx-2"></div>
  {/if}

  {#if isSettings}
    <SettingsNav primary />
  {:else}
    <NavContextMenu kind="area">
      <nav
        data-part="navigation"
        aria-label={m.nav_primaryAria()}
        use:persistScroll={'main-sidebar'}
        class="sidebar-nav flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-2 py-1 flex flex-col gap-0.5"
      >
        {#if moduleMode}
          {#if !moduleItems.some((item) => item.group)}
            <NavContextMenu
              compact={collapsed}
              kind="header"
              module={navMode.activeModule?.id}
              label={navMode.activeModule?.label}
              targetHrefs={moduleItems.map((item) => item.href)}
            >
              <div class="nav-group-head t-label {headCls}">{navMode.activeModule?.label}</div>
            </NavContextMenu>
          {/if}
          <!-- Module mode: only the active module's pages (ERPNext module view).
           Multi-area modules (Marketing = CRM + Socials) carry a group label. -->
          {#each moduleItems as item, i (item.id)}
            {@const active = isActive(item)}
            {#if item.group && item.group !== moduleItems[i - 1]?.group}
              <NavContextMenu
                compact={collapsed}
                kind="header"
                module={navMode.activeModule?.id}
                label={item.group}
                targetHrefs={moduleItems
                  .filter((row) => row.group === item.group)
                  .map((row) => row.href)}
              >
                <div class="nav-group-head t-label {headCls}">{item.group}</div>
              </NavContextMenu>
            {/if}
            <NavContextMenu compact={collapsed} kind="item" href={item.href} label={item.label}>
              <Tooltip
                label={item.label}
                id={`nav-tip-mod-${item.id}`}
                placement="right"
                disabled={!showTooltips}
                openDelay={150}
                asChild
              >
                {#snippet children(trigger)}
                  <a
                    use:moduleNavigation.link
                    href={item.href}
                    {...trigger}
                    class="nav-row {rowJustify} {item.indent ? 'sub-item' : ''} {item.hint
                      ? 'has-hint'
                      : ''} {active ? 'nav-active accent' : ''}"
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                  >
                    <NavIcon icon={item.icon} size={iconSizes.md} class="nav-icon shrink-0" />
                    <span class="nav-text {labelCls}">
                      <span class="nav-label">{item.label}</span>
                      {#if item.hint}<span class="nav-hint">{item.hint}</span>{/if}
                    </span>
                    {#if item.badge != null}
                      <span class="nav-badge {labelCls}">{item.badge}</span>
                    {/if}
                    {#if currentHome === item.href}
                      <Star size={iconSizes.xs} class="home-pin {labelCls}" />
                    {/if}
                  </a>
                {/snippet}
              </Tooltip>
            </NavContextMenu>
          {/each}
        {:else if navMode.mode === 'personal' || !navMode.canUseFull}
          <PersonalSidebar {collapsed} />
        {:else}
          {#each orderedSections as section (section.id)}
            {@const items = orderedItems(section).filter((it) => canViewPath(it.href))}

            {#if hasVisibleSectionItems(section, canViewPath) || (String(section.id).startsWith('custom:') && (canEditNav() || canEditAccess()))}
              <NavContextMenu
                compact={collapsed}
                kind="header"
                sectionId={String(section.id)}
                label={section.label}
                targetHrefs={items.map((item) => item.href)}
              >
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                <div
                  tabindex={0}
                  class="nav-group-head t-label {headCls} {reorderable
                    ? 'grab'
                    : ''} {drag?.type === 'section' && drag.sectionId === String(section.id)
                    ? 'dragging'
                    : ''}"
                  draggable={reorderable}
                  ondragstart={(e) => startSectionDrag(e, String(section.id))}
                  ondragover={(e) => onSectionDragOver(e, String(section.id))}
                  ondragend={endDrag}
                >
                  {section.label}
                </div>
              </NavContextMenu>
              {#each items as item (item.href)}
                {@const active = isActive(item)}
                <NavContextMenu compact={collapsed} kind="item" href={item.href} label={item.label}>
                  <Tooltip
                    label={item.label}
                    id={`nav-tip-${item.href}`}
                    placement="right"
                    disabled={!showTooltips}
                    openDelay={150}
                    asChild
                  >
                    {#snippet children(trigger)}
                      <a
                        use:moduleNavigation.link
                        href={item.href}
                        {...trigger}
                        class="nav-row {rowJustify} {reorderable ? 'grab' : ''} {drag?.type ===
                          'item' && drag.href === item.href
                          ? 'dragging'
                          : ''} {active
                          ? section.tone === 'brand'
                            ? 'nav-active brand'
                            : 'nav-active accent'
                          : ''}"
                        aria-label={item.label}
                        aria-current={active ? 'page' : undefined}
                        draggable={reorderable}
                        ondragstart={(e) =>
                          startItemDrag(
                            e,
                            section,
                            item.href,
                            items.map((i) => i.href),
                          )}
                        ondragover={(e) => onItemDragOver(e, String(section.id), item.href)}
                        ondragend={endDrag}
                      >
                        {#snippet navIconEl()}
                          <NavIcon icon={item.icon} size={18} class="nav-icon shrink-0" />
                        {/snippet}
                        {#if item.href === '/finances' && financeSync.active && showTooltips}
                          <!-- Collapsed: progress rides the icon border (360°, rounded) instead
                       of a separate badge that would widen the icon-only row. -->
                          <span
                            class="icon-ring"
                            class:indeterminate={financeSync.total == null}
                            style="--sync-pct:{financeSync.percent}"
                          >
                            {@render navIconEl()}
                          </span>
                        {:else}
                          {@render navIconEl()}
                        {/if}
                        <span class="nav-label {labelCls}">{item.label}</span>
                        {#if item.href === '/finances' && !showTooltips}
                          <FinanceSyncBadge />
                        {/if}
                        {#if currentHome === item.href}
                          <Star size={iconSizes.xs} class="home-pin {labelCls}" />
                        {/if}
                      </a>
                    {/snippet}
                  </Tooltip>
                </NavContextMenu>
              {/each}

              <!-- Collapsible subsections (Customer Support → Channels) -->
              {#each section.subsections ?? [] as sub (sub.id)}
                {@const subItems = sub.items.filter((it) => canViewPath(it.href))}
                {#if subItems.length}
                  {@const open = !collapsedSubs[sub.id]}
                  {#if !collapsed}
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      class="nav-subhead {rowJustify} {headCls}"
                      onclick={() => toggleSub(sub.id)}
                      aria-expanded={open}
                    >
                      {#if open}
                        <ChevronDown size={iconSizes.sm} class="shrink-0 opacity-60" />
                      {:else}
                        <ChevronRight size={iconSizes.sm} class="shrink-0 opacity-60" />
                      {/if}
                      <span class="t-label">{sub.label}</span>
                    </Button>
                  {/if}
                  {#if open || collapsed}
                    {#each subItems as item (item.href)}
                      {@const active = isActive(item)}
                      <NavContextMenu
                        compact={collapsed}
                        kind="item"
                        href={item.href}
                        label={item.label}
                      >
                        <Tooltip
                          label={item.label}
                          id={`nav-tip-${item.href}`}
                          placement="right"
                          disabled={!showTooltips}
                          openDelay={150}
                          asChild
                        >
                          {#snippet children(trigger)}
                            <a
                              use:moduleNavigation.link
                              href={item.href}
                              {...trigger}
                              class="nav-row sub-item {rowJustify} {active
                                ? 'nav-active accent'
                                : ''}"
                              aria-label={item.label}
                              aria-current={active ? 'page' : undefined}
                            >
                              <NavIcon icon={item.icon} size={18} class="nav-icon shrink-0" />
                              <span class="nav-label {labelCls}">{item.label}</span>
                              {#if currentHome === item.href}
                                <Star size={iconSizes.xs} class="home-pin {labelCls}" />
                              {/if}
                            </a>
                          {/snippet}
                        </Tooltip>
                      </NavContextMenu>
                    {/each}
                  {/if}
                {/if}
              {/each}

              <div class="h-px bg-[var(--hairline)] my-1.5 mx-1"></div>
            {/if}
          {/each}
        {/if}
      </nav>
    </NavContextMenu>
  {/if}

  <!-- Pinned footer: global utilities + brand (the logo lives at the bottom now) -->
  <div class="sidebar-footer" class:rail-footer={collapsed}>
    <SidebarUtilities {collapsed}>
      {#snippet brand()}
        {#if isMd}
          <a
            use:moduleNavigation.link
            href="/"
            class="brand-row"
            aria-label={serverVersion
              ? `${getBranding().fullName} ${serverVersion.title}`
              : getBranding().fullName}
          >
            <span class="brand-copy">
              <span class="brand-name t-body"><HubWordmark /></span>
              {#if serverVersion}
                <span
                  class="brand-version t-telemetry"
                  class:on-dev={serverVersion.dev}
                  title={serverVersion.title}>{serverVersion.text}</span
                >
              {/if}
            </span>
          </a>
        {/if}
      {/snippet}
    </SidebarUtilities>
  </div>
</aside>

<style>
  .sidebar-footer {
    flex-shrink: 0;
    padding: var(--space-2);
    border-top: 1px solid var(--color-border-default);
  }
  .sidebar-footer.rail-footer {
    padding-inline: var(--space-1);
  }
  /* Rows keep their height and the nav scrolls instead of squishing them.
     Scrollbar hidden (content still scrolls via wheel/trackpad). */
  .sidebar-nav {
    scrollbar-width: none; /* Firefox */
  }
  .sidebar-nav::-webkit-scrollbar {
    width: 0;
    height: 0;
  }
  .sidebar-nav > :global(*) {
    flex-shrink: 0;
  }
  .nav-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: var(--control-height-lg);
    padding: 0 0.625rem;
    border-radius: var(--radius-md);
    font-size: var(--font-size-body);
    font-weight: 500;
    color: var(--color-muted);
    text-decoration: none;
    white-space: nowrap;
    position: relative;
    transition:
      color var(--duration-fast) var(--ease-standard),
      background-color var(--duration-fast) var(--ease-standard);
  }
  .nav-row.sub-item {
    margin-left: var(--space-2);
  }
  /* Module view "console" rows: label + one-line purpose, live badge at the end. */
  .nav-row.has-hint {
    padding-block: var(--space-1);
  }
  .nav-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
    line-height: 1.25;
  }
  /* Collapsed rail: the label wrapper carries Tailwind's `hidden`, but the
     scoped `display: flex` above outranks it — a zero-width flex item plus the
     row's gap stayed in the line and shoved every module icon ~6px left of
     centre. Keyed on the rail's OWN state, never on the `hidden` class: when
     the rail is expanded that class arrives as `hidden md:inline`, and a rule
     matching `.hidden` also outranks the `md:inline` half, which blanked every
     module label on desktop (owner screenshot 2026-09-22). */
  aside.is-collapsed .nav-text,
  aside.is-collapsed .nav-badge {
    display: none;
  }
  .nav-text .nav-label {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nav-hint {
    font-size: var(--font-size-caption);
    font-weight: 400;
    color: var(--color-text-tertiary);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nav-badge {
    flex-shrink: 0;
    min-width: 1.25rem;
    padding: 0 var(--space-1);
    border-radius: var(--radius-full);
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    color: var(--color-link);
    font-size: var(--font-size-caption);
    font-weight: 600;
    line-height: 1.25rem;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }
  /* Drag-to-reorder affordances: links read as links; grab only once a drag starts */
  .grab {
    cursor: pointer;
  }
  .dragging {
    opacity: 0.4;
    cursor: grabbing;
  }
  /* Collapse toggle: top of the rail, revealed on sidebar hover (or focus).
     Forwarded class on <Button>, so it needs :global() under a scoped anchor. */
  /* The collapse toggle takes NO width until the rail is hovered, so the module
     name owns the full row at rest; on hover the button grows in and the name
     (flex-1 + truncate) shrinks with it — one width transition, no jump. The
     negative margin cancels the row's gap while the button is collapsed. */
  aside :global(.collapse-btn) {
    width: 0;
    min-width: 0;
    padding-inline: 0;
    margin-left: calc(-1 * var(--space-1));
    opacity: 0;
    overflow: hidden;
    transition:
      width var(--duration-normal) var(--ease-standard),
      margin-left var(--duration-normal) var(--ease-standard),
      opacity var(--duration-fast) var(--ease-standard);
  }
  aside:hover :global(.collapse-btn),
  aside :global(.collapse-btn:focus-visible) {
    width: var(--control-height-xs);
    margin-left: 0;
    opacity: 1;
  }
  .brand-row {
    display: flex;
    align-items: center;
    min-width: 0;
    min-height: var(--control-height-touch);
    padding-inline: var(--space-1);
    border-radius: var(--radius-md);
    text-decoration: none;
    opacity: 0.85;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  .brand-row:hover {
    opacity: 1;
    background: var(--color-surface-2);
  }
  .brand-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: var(--space-1);
  }
  .brand-name {
    display: flex;
    align-items: baseline;
    gap: var(--space-1);
    white-space: nowrap;
    line-height: var(--line-height-compact);
  }
  .brand-version {
    overflow: hidden;
    color: var(--color-text-tertiary);
    font-family: var(--font-family-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .brand-version.on-dev {
    color: var(--color-success-fg);
  }
  /* Divider-bar placement: a 2px box (owner 2026-10-23) carries the house
     indeterminate sweep; under reduced motion the range becomes a still
     full-width accent line instead of a parked 40% segment. */
  .divider-bar {
    height: 2px;
    /* 2px bar + (space-1 − 1px) = the idle 1px hairline + space-1: no shift. */
    margin-bottom: calc(var(--space-1) - 1px);
  }
  @media (prefers-reduced-motion: reduce) {
    .divider-bar :global(.prg-range.indeterminate) {
      width: 100%;
    }
  }
  .nav-row :global(.nav-icon) {
    opacity: 0.75;
    transition: opacity var(--duration-fast) var(--ease-standard);
  }
  /* Sync progress as a 360° rounded border hugging the icon (collapsed rail). */
  .icon-ring {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-md);
  }
  .icon-ring::before {
    content: '';
    position: absolute;
    inset: -7px;
    border-radius: var(--radius-md);
    padding: var(--space-0-5);
    background: conic-gradient(
      from 0deg,
      var(--color-accent) calc(var(--sync-pct, 0) * 1%),
      var(--color-surface-2) 0
    );
    -webkit-mask:
      linear-gradient(var(--color-foreground) 0 0) content-box,
      linear-gradient(var(--color-foreground) 0 0);
    mask:
      linear-gradient(var(--color-foreground) 0 0) content-box,
      linear-gradient(var(--color-foreground) 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    pointer-events: none;
  }
  .icon-ring.indeterminate::before {
    background: conic-gradient(
      from var(--sync-angle, 0deg),
      var(--color-surface-2) 0 70%,
      var(--color-accent) 100%
    );
    animation: icon-ring-sweep 0.9s linear infinite;
  }
  /* Animate the gradient's START ANGLE so the accent arc travels around a FIXED
     rounded frame — rotating the element itself would spin the whole (corners
     and all) border, which reads as the container tumbling. Needs @property so
     the <angle> custom prop interpolates instead of jumping. */
  @property --sync-angle {
    syntax: '<angle>';
    inherits: false;
    initial-value: 0deg;
  }
  @keyframes icon-ring-sweep {
    to {
      --sync-angle: 360deg;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .icon-ring.indeterminate::before {
      animation: none;
    }
  }
  .nav-row:hover {
    color: var(--color-foreground);
    background: var(--color-surface-1);
  }
  .nav-row:hover :global(.nav-icon) {
    opacity: 1;
  }
  .nav-row :global(.home-pin) {
    margin-left: auto;
    opacity: 0.5;
    color: var(--color-link);
  }
  .nav-active.accent {
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
    font-weight: 600;
  }
  .nav-active.accent :global(.nav-icon) {
    opacity: 1;
    color: var(--color-link);
  }
  .nav-active.brand {
    color: var(--color-brand-pink);
    background: color-mix(in srgb, var(--color-brand-pink) 12%, transparent);
    font-weight: 600;
  }
  .nav-active.brand :global(.nav-icon) {
    opacity: 1;
    color: var(--color-brand-pink);
  }
  /* "You are here" left indicator bar */
  .nav-active::before {
    content: '';
    position: absolute;
    left: -0.5rem;
    top: 50%;
    transform: translateY(-50%);
    width: 3px;
    height: 1.1rem;
    border-radius: 0 2px 2px 0;
    background: currentColor;
    animation: indicator-in 220ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  .nav-group-head {
    padding: var(--space-2) var(--space-3) var(--space-1);
  }
  .nav-subhead {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-2) var(--space-3) var(--space-1);
    background: none;
    border: none;
    cursor: pointer;
    color: color-mix(in srgb, var(--color-foreground) 52%, transparent);
    text-align: left;
  }
  .nav-subhead:hover {
    color: var(--color-foreground);
  }

  /* ── Top utility row (Reliability + Marketplace) ── */
  .top-row {
    display: flex;
    flex-direction: row;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    align-items: center;
  }
  .top-row.is-collapsed {
    flex-direction: column;
  }
  .top-pill {
    display: flex;
    align-items: center;
    /* gap:0 — the label owns its own (animated) left margin so a collapsed
       label leaves ZERO trailing space and the icon stays perfectly centered. */
    gap: 0;
    height: var(--control-height-md);
    min-width: 2rem;
    padding: 0 var(--space-2);
    border-radius: var(--radius-md);
    color: var(--color-muted);
    text-decoration: none;
    overflow: hidden;
    /* Smoothly resize the pill as its label expands/collapses. */
    transition:
      color var(--duration-fast) var(--ease-standard),
      background-color var(--duration-fast) var(--ease-standard),
      width var(--duration-normal) var(--ease-spring);
  }
  /* Inactive pills are square so their icon is dead-centered. */
  .top-pill:not(.active) {
    justify-content: center;
    width: 2rem;
  }
  .top-pill:hover {
    color: var(--color-foreground);
    background: var(--color-surface-1);
  }
  .top-pill.active {
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
    justify-content: flex-start;
    /* Content-sized (icon + expanding label) so width animates with the label
       instead of snapping wide via flex-grow. */
    flex: 0 1 auto;
    padding: 0 var(--space-3);
  }
  .top-label {
    max-width: 0;
    margin-left: 0;
    opacity: 0;
    overflow: hidden;
    white-space: nowrap;
    font-size: var(--font-size-body);
    font-weight: 600;
    letter-spacing: 0.02em;
    transition:
      max-width var(--duration-normal) var(--ease-spring),
      margin-left var(--duration-normal) var(--ease-spring),
      opacity var(--duration-normal) var(--ease-standard);
  }
  .top-label.show {
    max-width: 140px;
    margin-left: var(--space-2);
    opacity: 1;
  }

  @keyframes indicator-in {
    from {
      transform: translateY(-50%) scaleY(0.3);
      opacity: 0;
    }
    to {
      transform: translateY(-50%) scaleY(1);
      opacity: 1;
    }
  }
</style>
