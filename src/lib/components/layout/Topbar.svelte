<script lang="ts">
  import HubWordmark from './HubWordmark.svelte';
  import { getBranding } from '$lib/branding.svelte';
  import PersonalSidebar from '$lib/components/navigation/PersonalSidebar.svelte';
  import SettingsNav from '$lib/components/settings/SettingsNav.svelte';
  import SettingsLayerHeader from '$lib/components/settings/SettingsLayerHeader.svelte';
  import { settingsLayer } from '$lib/nav/settings-layer.svelte';
  import { afterNavigate } from '$lib/navigation';
  import { tryUseActions } from '$lib/services/actions/context';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { loadingIndicator } from '$lib/state/ui/loading-indicator.svelte';
  import NavContextMenu from './NavContextMenu.svelte';
  import { createModuleNavigation } from '$lib/shell/module-navigation';
  const moduleNavigation = createModuleNavigation();
  import { useDropRegistry } from '$lib/shell/drop-context.svelte';
  import { Upload } from 'lucide-svelte';
  const dropRegistry = useDropRegistry();
  import { canonicalPath } from '$lib/canonical-path';
  // Mobile-only header (< md). At md+ the sidebar carries brand + host + nav,
  // and the floating SidebarUtilities carries the global actions.
  import Sheet from '$lib/components/ui/foundations/Sheet.svelte';
  import { utilityLinks } from './utility-links';
  import HostPill from '../hosts/HostPill.svelte';
  import ProfileMenu from './ProfileMenu.svelte';
  import EnvBadge from './EnvBadge.svelte';
  import NotificationsPopup from './NotificationsPopup.svelte';
  import MinionLogo from './MinionLogo.svelte';
  import CompanySwitcher from './CompanySwitcher.svelte';
  import { canViewPath } from '$lib/access/can.svelte';
  import { navMode, navModuleData } from '$lib/state/ui/nav-mode.svelte';
  import { visibleModules, type ModuleNavItem } from '$lib/nav/modules';
  import { togglePalette } from '$lib/state/ui/command-palette.svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import * as m from '$lib/paraglide/messages';
  import {
    House,
    Menu,
    X,
    Search,
    Bell,
    LogOut,
    User,
    ChevronDown,
    ChevronsUpDown,
    Check,
    LayoutList,
  } from 'lucide-svelte';
  import NavIcon from './NavIcon.svelte';
  import {
    notifications,
    subscribeNotificationsPolling,
  } from '$lib/state/features/notifications.svelte';
  import { onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { userState, logout } from '$lib/state/features/user.svelte';
  import { Button, iconSizes } from '$lib/components/ui';

  import { floatingLayer } from '$lib/components/ui/floating-layer.svelte';
  function isActive(item: ModuleNavItem): boolean {
    return item.activeWhen
      ? item.activeWhen(page.url)
      : item.matcher(canonicalPath(page.url.pathname));
  }
  const topItems = $derived(utilityLinks(canViewPath, page.data.qaLoansLink));
  const isSettings = $derived(settingsLayer.isOpen);
  const actions = tryUseActions();
  const settingsBusy = $derived(
    Boolean(actions?.indicatorVisible || conn.connecting) &&
      loadingIndicator.placement === 'icon-ring',
  );
  const isWorkforce = $derived(canonicalPath(page.url.pathname).startsWith('/workforce'));
  const iconOnlyBrand = new MediaQuery('(max-width: 400px)');

  // Mobile is ALWAYS module-scoped, for every role — `navMode.isModule` only
  // gates the DESKTOP Sidebar's full-vs-module view (untouched here) and is
  // deliberately NOT consulted below. `navMode.activeModule` itself already
  // resolves unconditionally: the module the CURRENT ROUTE belongs to, else
  // the last module picked from this same picker, else the first module the
  // user can see (`visibleModules()[0]`) — that fallback also covers routes
  // no module claims (e.g. `/notifications`); `/home` itself resolves to the
  // Organization module via its own matcher, so it's covered too. This is
  // the exact getter Sidebar's module view reads — no forked list.
  const moduleItems = $derived(navMode.activeModule?.items ?? []);

  // Compact module picker for the sheet header — the only way to move
  // between modules on mobile now that the sheet never shows the full
  // section list. Same `visibleModules()` data ModuleSwitcher.svelte reads,
  // but NOT that component: its Zag Dropdown portals its menu to
  // `document.body`, which renders behind a native `showModal()` <dialog>'s
  // top layer (the sheet), so the popover opened and was immediately
  // unreachable/invisible. This picker never leaves the sheet's own DOM
  // subtree, so it has no top-layer conflict.
  const pickerModules = $derived(visibleModules(navModuleData(), canViewPath));
  const pickerActive = $derived(navMode.activeModule);
  const PickerIcon = $derived(navMode.mode === 'personal' ? House : (pickerActive?.icon ?? House));
  const pickerLabel = $derived(
    navMode.mode === 'personal'
      ? m.nav_personalHome()
      : (pickerActive?.label ?? m.nav_personalHome()),
  );

  let modulePickerOpen = $state(false);
  let modulePickerRoot = $state<HTMLDivElement | null>(null);
  function selectModule(id: string) {
    modulePickerOpen = false;
    const mod = pickerModules.find((m) => m.id === id);
    if (!mod) return;
    navMode.pickModule(mod.id);
    void moduleNavigation.go(mod.href);
  }
  function onPickerPointerDown(e: PointerEvent) {
    if (modulePickerOpen && modulePickerRoot && !modulePickerRoot.contains(e.target as Node)) {
      modulePickerOpen = false;
    }
  }
  function onPickerKeydown(e: KeyboardEvent) {
    if (modulePickerOpen && e.key === 'Escape') {
      modulePickerOpen = false;
      e.stopPropagation();
    }
  }

  let mobileMenuOpen = $state(false);
  function toggleMobileMenu() {
    notificationsOpen = false;
    mobileMenuOpen = !mobileMenuOpen;
  }
  afterNavigate(() => {
    mobileMenuOpen = false;
    modulePickerOpen = false;
  });
  function closeMobileMenu() {
    mobileMenuOpen = false;
  }
  // Covers every close path, including the Sheet's own X/backdrop/Escape,
  // which set `mobileMenuOpen` directly through the two-way `bind:open`
  // rather than through `closeMobileMenu()`.
  $effect(() => {
    if (!mobileMenuOpen) modulePickerOpen = false;
  });

  let notificationsOpen = $state(false);

  const displayName = $derived(userState.user?.displayName ?? userState.user?.email ?? '');
  const email = $derived(userState.user?.email ?? '');

  // Secondary utility group (Reliability/Marketplace/Cloud/Killswitches,
  // Settings, Notifications, account, sign out) — collapsed by default,
  // remembered per session so it doesn't re-collapse on every open.
  const MORE_KEY = 'hub-mobile-nav-more-expanded';
  let moreExpanded = $state(false);
  function toggleMore() {
    moreExpanded = !moreExpanded;
    try {
      sessionStorage.setItem(MORE_KEY, moreExpanded ? '1' : '0');
    } catch {
      /* private mode / storage disabled — session-only default is fine */
    }
  }

  onMount(() => {
    navMode.hydrate();
    try {
      moreExpanded = sessionStorage.getItem(MORE_KEY) === '1';
    } catch {
      /* ignore */
    }
    const stopNotifications = subscribeNotificationsPolling();
    const desktop = window.matchMedia('(min-width: 48rem)');
    const closeOnDesktop = () => {
      if (desktop.matches) {
        mobileMenuOpen = false;
        notificationsOpen = false;
      }
    };
    closeOnDesktop();
    desktop.addEventListener('change', closeOnDesktop);
    return () => {
      desktop.removeEventListener('change', closeOnDesktop);
      stopNotifications();
    };
  });
</script>

<svelte:document onpointerdown={onPickerPointerDown} onkeydown={onPickerKeydown} />

<header
  class="mobile-topbar md:hidden shrink-0 relative z-[var(--layer-navigation,20)] bg-bg/95 backdrop-blur-md border-b border-[var(--hairline)]"
>
  {#if !iconOnlyBrand.current}
    <a
      use:moduleNavigation.link
      href="/"
      class="topbar-wordmark-row no-underline"
      aria-label={getBranding().fullName}
    >
      <MinionLogo size="sm" />
      <span class="mobile-brand-wordmark t-label"><HubWordmark /></span>
    </a>
  {/if}
  <div class="topbar-controls relative">
    <Button
      variant="ghost"
      size="xs"
      shape="icon"
      aria-label={m.shell_drop_title()}
      onclick={() => {
        if (dropRegistry) dropRegistry.open = true;
      }}><Upload size={iconSizes.sm} /></Button
    >
    <Button
      variant="ghost"
      size="xs"
      type="button"
      onclick={toggleMobileMenu}
      class="flex items-center justify-center w-9 h-[var(--control-height-lg)] rounded-lg text-muted hover:text-foreground hover:bg-bg3 transition-all duration-[var(--duration-fast)]"
      aria-label={m.topbar_toggleMenu()}
      aria-expanded={mobileMenuOpen}
    >
      {#if mobileMenuOpen}<X size={iconSizes.lg} />{:else}<Menu size={iconSizes.lg} />{/if}
    </Button>

    {#if iconOnlyBrand.current}
      <a
        use:moduleNavigation.link
        href="/"
        class="topbar-icon-brand no-underline"
        aria-label={getBranding().fullName}
      >
        <MinionLogo size="sm" />
      </a>
    {/if}

    <div class="h-5 w-px bg-[var(--hairline)] mx-1 shrink-0"></div>
    <div class="shrink-0 min-w-0"><HostPill /></div>

    <div class="flex-1 min-w-0"></div>

    <Button
      variant="ghost"
      size="xs"
      type="button"
      onclick={() => togglePalette()}
      class="flex items-center justify-center w-9 h-[var(--control-height-lg)] rounded-lg text-muted hover:text-foreground hover:bg-bg3 transition-all duration-[var(--duration-fast)]"
      aria-label={m.a11y_open_command_palette()}
      title="Command palette"
    >
      <Search size={18} />
    </Button>

    <!-- Notification bell -->
    <NotificationsPopup bind:open={notificationsOpen}>
      {#snippet trigger()}
        <span
          class="flex items-center justify-center w-9 h-[var(--control-height-lg)] rounded-lg text-muted hover:text-foreground hover:bg-bg3 transition-all duration-[var(--duration-fast)] relative"
          aria-label="{notifications.badgeCount} notifications"
          title="Notifications"
        >
          <Bell size={18} />
          {#if notifications.hasPending}
            <span
              class="absolute -top-0.5 -right-0.5 flex items-center justify-center min-w-[14px] h-[14px] px-1 rounded-full bg-destructive text-[length:var(--font-size-telemetry)] font-bold text-accent-foreground leading-none"
            >
              {notifications.badgeCount > 99 ? '99+' : notifications.badgeCount}
            </span>
          {/if}
        </span>
      {/snippet}
    </NotificationsPopup>

    <div class="shrink-0"><EnvBadge /></div>
    <div class="shrink-0"><ProfileMenu /></div>
  </div>

  <Sheet
    bind:open={mobileMenuOpen}
    labelledBy="mobile-nav-sheet-title"
    placement="left"
    size="sm"
    class="mobile-navigation-sheet"
  >
    {#snippet header()}
      <h2 id="mobile-nav-sheet-title" class="sr-only">{m.a11y4_sectionNavigation()}</h2>
      {#if isSettings}
        <SettingsLayerHeader busy={settingsBusy} />
      {:else}
        <div class="module-picker" bind:this={modulePickerRoot}>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            class="module-picker-trigger"
            aria-haspopup="menu"
            aria-expanded={modulePickerOpen}
            onclick={() => (modulePickerOpen = !modulePickerOpen)}
          >
            <PickerIcon size={iconSizes.md} class="shrink-0" />
            <span class="truncate">{pickerLabel}</span>
            <ChevronsUpDown size={iconSizes.sm} class="module-picker-chev shrink-0" />
          </Button>
          {#if modulePickerOpen}
            <div use:floatingLayer class="module-picker-menu" role="menu">
              <Button
                variant="ghost"
                size="sm"
                class="module-picker-item"
                onclick={() => {
                  modulePickerOpen = false;
                  closeMobileMenu();
                  navMode.setMode('personal');
                  void goto('/account/home');
                }}><House size={iconSizes.sm} /><span>{m.nav_personalHome()}</span></Button
              >
              {#each pickerModules as mod (mod.id)}
                {@const ModIcon = mod.icon}
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  class="module-picker-item"
                  role="menuitem"
                  aria-current={pickerActive?.id === mod.id ? 'true' : undefined}
                  onclick={() => selectModule(mod.id)}
                >
                  <NavIcon icon={ModIcon} size={iconSizes.sm} class="shrink-0" />
                  <span class="truncate">{mod.label}</span>
                  {#if pickerActive?.id === mod.id}
                    <Check size={iconSizes.sm} class="module-picker-check shrink-0" />
                  {/if}
                </Button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    {/snippet}
    {#snippet footer()}
      {#if !isSettings}
        <div class="mobile-menu-footer shrink-0 border-t border-[var(--hairline)] bg-bg2">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            class="mobile-more-toggle"
            aria-expanded={moreExpanded}
            aria-controls="mobile-nav-more"
            onclick={toggleMore}
          >
            <ChevronDown
              size={iconSizes.sm}
              class="mobile-more-chevron {moreExpanded ? 'open' : ''}"
            />
            <span>{m.nav_moreOptions()}</span>
          </Button>
          {#if moreExpanded}
            <div id="mobile-nav-more" class="px-2 pb-2 flex flex-col gap-1">
              {#each topItems as item (item.href)}
                {@const Icon = item.icon}
                {@const active = canonicalPath(page.url.pathname).startsWith(item.href)}
                <a
                  use:moduleNavigation.link
                  href={item.href}
                  class="mobile-nav-link {active ? 'active' : ''}"
                  aria-current={active ? 'page' : undefined}
                  onclick={closeMobileMenu}
                >
                  <Icon size={iconSizes.md} /><span>{item.label}</span>
                </a>
              {/each}

              <!-- Notifications link -->
              {#if canViewPath('/notifications')}
                <a
                  use:moduleNavigation.link
                  href="/notifications"
                  class="mobile-nav-link text-xs"
                  onclick={closeMobileMenu}
                >
                  <Bell size={iconSizes.md} />
                  <span>{m.misc_notifications()}</span>
                  {#if notifications.hasPending}
                    <span
                      class="ml-auto text-[length:var(--font-size-telemetry)] font-bold px-1.5 py-0.5 rounded-full bg-destructive text-accent-foreground leading-none"
                    >
                      {notifications.badgeCount > 99 ? '99+' : notifications.badgeCount}
                    </span>
                  {/if}
                </a>
              {/if}

              <!-- User row -->
              <a
                use:moduleNavigation.link
                href="/account"
                class="mobile-nav-link text-xs mt-1"
                onclick={closeMobileMenu}
              >
                <User size={iconSizes.md} />
                <span class="truncate">{displayName || email}</span>
              </a>

              <!-- Logout -->
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onclick={logout}
                class="mobile-nav-link text-xs text-muted hover:text-destructive"
              >
                <LogOut size={iconSizes.md} />
                <span>{m.profile_logout()}</span>
              </Button>

              {#if isWorkforce}
                <div class="px-3 py-2"><CompanySwitcher /></div>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    {/snippet}
    {#if isSettings}
      <SettingsNav primary />
    {:else}
      <NavContextMenu kind="area">
        <nav
          data-part="navigation"
          aria-label={m.nav_primaryAria()}
          class="mobile-menu-nav flex flex-col sm:flex-row sm:gap-4 px-2 pt-2 pb-1"
        >
          <div class="flex-1 min-w-0">
            {#if navMode.mode === 'personal'}
              <PersonalSidebar />
            {:else}
              {#if !moduleItems.some((item) => item.group)}
                <NavContextMenu
                  kind="header"
                  module={navMode.activeModule?.id}
                  label={navMode.activeModule?.label}
                  targetHrefs={moduleItems.map((item) => item.href)}
                >
                  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                  <div class="t-label" tabindex="0">{navMode.activeModule?.label}</div>
                </NavContextMenu>
              {/if}
              {#each moduleItems as item, i (item.id)}
                {#if item.group && item.group !== moduleItems[i - 1]?.group}
                  <NavContextMenu
                    kind="header"
                    module={navMode.activeModule?.id}
                    label={item.group}
                    targetHrefs={moduleItems
                      .filter((row) => row.group === item.group)
                      .map((row) => row.href)}
                  >
                    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                    <div
                      class="px-3 py-1 text-[length:var(--font-size-telemetry)] font-semibold uppercase tracking-wider text-muted-strong mt-1"
                      tabindex="0"
                    >
                      {item.group}
                    </div>
                  </NavContextMenu>
                {/if}
                <NavContextMenu kind="item" href={item.href} label={item.label}>
                  <a
                    use:moduleNavigation.link
                    href={item.href}
                    aria-current={isActive(item) ? 'page' : undefined}
                    class="mobile-nav-link {item.indent ? 'sub-item' : ''} {isActive(item)
                      ? 'active'
                      : ''}"
                    onclick={closeMobileMenu}
                  >
                    <NavIcon icon={item.icon} size={iconSizes.md} />
                    <span>{item.label}</span>
                  </a>
                </NavContextMenu>
              {/each}
            {/if}
          </div>
        </nav>
      </NavContextMenu>
    {/if}
  </Sheet>
</header>

<style>
  .mobile-topbar {
    min-height: var(--page-header-height);
    height: auto;
  }
  .topbar-wordmark-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-width: 0;
    padding: var(--space-3) var(--space-3) 0;
  }
  .mobile-brand-wordmark {
    min-width: 0;
  }
  .topbar-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    min-height: var(--page-header-height);
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
  }
  .topbar-icon-brand {
    display: none;
    align-items: center;
    justify-content: center;
    min-width: var(--control-height-touch);
    min-height: var(--control-height-touch);
  }
  .mobile-topbar :global(button) {
    min-width: var(--control-height-touch);
    min-height: var(--control-height-touch);
    flex-shrink: 0;
  }
  @media (max-width: 400px) {
    .topbar-wordmark-row {
      display: none;
    }
    .topbar-icon-brand {
      display: flex;
    }
  }
  .mobile-menu-nav {
    overscroll-behavior: contain;
  }
  .mobile-menu-footer {
    width: 100%;
    max-width: 100%;
    max-height: 50dvh;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  /* `.mobile-more-toggle`/`.mobile-more-chevron` are forwarded `class` props
     into the shared `Button`/lucide icon components, so they render on
     elements this component didn't create directly — plain scoped selectors
     never match them, hence `:global()` anchored on a local ancestor. */
  .mobile-menu-footer :global(.mobile-more-toggle) {
    width: 100%;
    min-height: var(--control-height-touch);
    padding: var(--space-2) var(--space-3);
    color: var(--color-text-secondary, var(--color-muted));
  }
  .mobile-menu-footer :global(.mobile-more-toggle:hover) {
    color: var(--color-text-primary, var(--color-foreground));
    background: var(--color-bg3);
  }
  .mobile-menu-footer :global(.mobile-more-toggle > span) {
    flex: 1;
    justify-content: flex-start;
    gap: var(--space-2);
  }
  .mobile-menu-footer :global(.mobile-more-chevron) {
    flex-shrink: 0;
    transition: transform var(--duration-fast) var(--ease-standard);
  }
  .mobile-menu-footer :global(.mobile-more-chevron.open) {
    transform: rotate(180deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .mobile-menu-footer :global(.mobile-more-chevron) {
      transition: none;
    }
  }

  /* Compact module picker (sheet header) — a hand-rolled absolute-positioned
     panel, NOT a Zag Dropdown: Zag portals its menu to `document.body`, which
     renders behind a native `showModal()` <dialog>'s top layer, so it would
     open invisibly/unreachable inside this sheet. Everything here stays in
     the sheet's own DOM subtree instead (mirrors ColumnFilter.svelte's
     hand-rolled outside-click pattern). */
  .module-picker {
    position: relative;
    min-width: 0;
  }
  .module-picker :global(.module-picker-trigger) {
    width: 100%;
    justify-content: flex-start;
  }
  .module-picker :global(.module-picker-trigger > span) {
    flex: 1;
    justify-content: flex-start;
    gap: var(--space-2);
    min-width: 0;
  }
  .module-picker-menu {
    position: absolute;
    top: calc(100% + var(--space-1));
    left: 0;
    z-index: var(--layer-dropdown);
    min-width: 14rem;
    max-width: calc(100vw - 2 * var(--space-4));
    max-height: 60vh;
    overflow-y: auto;
    background: var(--color-overlay);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-overlay);
    padding: var(--space-1);
  }
  .module-picker :global(.module-picker-item) {
    width: 100%;
    min-height: var(--control-height-touch);
    justify-content: flex-start;
  }
  .module-picker :global(.module-picker-item > span) {
    flex: 1;
    justify-content: flex-start;
    gap: var(--space-2);
    min-width: 0;
  }
  .module-picker :global(.module-picker-check) {
    color: var(--color-link);
    margin-left: auto;
  }

  .mobile-nav-link {
    min-height: var(--control-height-touch);
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-lg);
    font-size: var(--font-size-body);
    font-weight: 500;
    color: var(--color-muted);
    text-decoration: none;
    position: relative;
    transition: all var(--duration-fast) var(--ease-standard);
  }
  .mobile-nav-link:hover {
    color: var(--color-foreground);
    background: var(--color-bg3);
  }
  .mobile-nav-link.active {
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
    font-weight: 600;
  }
  /* Module view's nested item (e.g. CRM Insights under CRM Dashboard) —
     mirrors Sidebar's `.nav-row.sub-item`. */
  .mobile-nav-link.sub-item {
    margin-left: var(--space-2);
  }
  /* Active left indicator bar — matches desktop sidebar. (No `.active-brand`
     variant here: mobile's module-scoped list has no brand-toned section —
     that tone only existed in the removed full-section-list branch.) */
  .mobile-nav-link.active::before {
    content: '';
    position: absolute;
    left: 0;
    top: 50%;
    transform: translateY(-50%);
    width: 2.5px;
    height: 1rem;
    border-radius: 0 2px 2px 0;
    background: currentColor;
    animation: indicator-in 220ms cubic-bezier(0.22, 1, 0.36, 1);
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

  /* Pinned footer: slightly different hover bg for contrast */
  .mobile-menu-footer .mobile-nav-link:hover {
    background: var(--color-bg3);
  }
  @media (prefers-reduced-motion: reduce) {
    .mobile-nav-link,
    .mobile-nav-link.active::before {
      animation: none;
      transition: none;
    }
  }
</style>
