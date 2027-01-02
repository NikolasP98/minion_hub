<script lang="ts">
  let { placement = 'bottom' }: { placement?: 'top' | 'bottom' | 'left' | 'right' } = $props();
  import { isAdmin, userState, logout } from '$lib/state/features/user.svelte';
  import {
    hostsState,
    loadHosts,
    selectChannel,
    writeDevGatewayPick,
  } from '$lib/state/features/hosts.svelte';
  import { wsConnect, wsDisconnect } from '$lib/services/gateway.svelte';
  import { locale } from '$lib/state/ui/locale.svelte';
  import { invalidateAll } from '$app/navigation';
  import { probeDevGateway, type DevGatewayStatus } from '$lib/services/dev-gateway-probe';
  import { page } from '$app/state';
  import * as m from '$lib/paraglide/messages';
  import {
    LogOut,
    Globe,
    GitBranch,
    User,
    Settings,
    Eye,
    ChevronRight,
    Undo2,
    KeyRound,
  } from 'lucide-svelte';
  import UserAvatar from '$lib/components/users/UserAvatar.svelte';
  import { iconSizes, Dropdown } from '$lib/components/ui';
  import type { DropdownItem } from '$lib/components/ui';
  import RoleSimulationDialog, {
    simulationErrorMessage,
  } from '$lib/components/users/RoleSimulationDialog.svelte';
  import { inactiveSimulation, type RoleSimulationState } from '$lib/role-simulation';
  import { transitionRoleSimulation } from '$lib/services/role-simulation-client';
  import { tryUseActions } from '$lib/services/actions/context';
  import { clearScreenCache } from '$lib/shell/screen-cache.svelte';
  import { toastError } from '$lib/state/ui/toast.svelte';

  const actions = tryUseActions();
  const simulation = $derived(
    (page.data as { roleSimulation?: RoleSimulationState }).roleSimulation ?? inactiveSimulation(),
  );
  let simulationOpen = $state(false);
  let simulationBusy = $state(false);

  const displayName = $derived(userState.user?.displayName ?? userState.user?.email ?? '');
  const email = $derived(userState.user?.email ?? '');
  const avatarUrl = $derived(userState.user?.avatarUrl ?? null);
  const role = $derived(userState.role ?? '');
  const channels = $derived(hostsState.channels);
  const activeChannel = $derived(hostsState.activeChannel ?? channels[0]?.channel ?? null);
  const devNeedsAttention = $derived(
    hostsState.devGatewayPickRejected || hostsState.devGatewayNeedsPick,
  );
  const showBuildChannel = $derived(
    !simulation.active && isAdmin.value && (channels.length > 0 || devNeedsAttention),
  );

  const devGateways = $derived(
    showBuildChannel &&
      activeChannel === 'dev' &&
      ((hostsState.devGateways?.length ?? 0) > 1 || hostsState.devGatewayPickRejected)
      ? (hostsState.devGateways ?? [])
      : [],
  );
  let menuOpen = $state(false);
  let switching = $state(false);
  let status = $state<Record<string, DevGatewayStatus>>({});

  $effect(() => {
    if (!menuOpen || !devGateways.length) return;
    const controller = new AbortController();
    const choices = devGateways;
    const refresh = () => {
      for (const gateway of choices) {
        void probeDevGateway(gateway.url, controller.signal).then((result) => {
          if (!controller.signal.aborted) status[gateway.id] = result;
        });
      }
    };
    status = {};
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  });

  // Account header + account link + preference toggles + logout. Language and
  // build channel stay open so their live badges update in place. Gateway
  // plumbing is admin-only; regular users follow the org assignment.
  const items = $derived<DropdownItem[]>([
    { value: 'header', label: displayName, href: '/account' },
    { value: 'account', label: m.nav_account(), icon: User, href: '/account' },
    { value: 'settings', label: m.nav_settings(), icon: Settings, href: '/settings/appearance' },
    ...(simulation.active
      ? [
          { value: 'simulation-start-divider', label: '', divider: true },
          {
            value: 'simulation-edit',
            label: m.roleSimulation_change(),
            ariaLabel: m.roleSimulation_changeAria({
              role: simulation.roleName ?? simulation.roleKey ?? '',
            }),
            disabled: simulationBusy || !simulation.eligible || simulation.invalid,
          },
          {
            value: 'simulation',
            label: m.roleSimulation_finish(),
            icon: Undo2,
            disabled: simulationBusy,
          },
          { value: 'simulation-end-divider', label: '', divider: true },
        ]
      : simulation.eligible
        ? [
            {
              value: 'simulation',
              label: m.roleSimulation_open(),
              icon: Eye,
              disabled: simulationBusy,
            },
          ]
        : []),
    { value: 'language', label: m.settings_language(), icon: Globe, closeOnSelect: false },
    ...(showBuildChannel
      ? [
          {
            value: 'build-channel',
            label: m.hosts_buildChannel(),
            icon: GitBranch,
            closeOnSelect: false,
            disabled: switching || (channels.length < 2 && !devNeedsAttention),
          },
        ]
      : []),
    ...(activeChannel === 'dev' && showBuildChannel && hostsState.devGatewayPickRejected
      ? [{ value: 'dev-pick-rejected', label: m.hosts_devPickUnavailable(), disabled: true }]
      : []),
    ...devGateways.map((gateway) => ({
      value: `dev-gateway:${gateway.id}`,
      label: gateway.name,
      closeOnSelect: false,
      disabled: switching,
    })),
    { value: 'logout', label: m.profile_logout(), icon: LogOut, danger: true },
  ]);

  function onSelect(value: string) {
    if (value === 'language') locale.toggle();
    else if (value === 'build-channel') void switchBuildChannel();
    else if (value.startsWith('dev-gateway:')) {
      const gateway = devGateways.find((choice) => value === `dev-gateway:${choice.id}`);
      if (gateway && !switching) {
        writeDevGatewayPick(gateway.id);
        void reloadGateway();
      }
    } else if (value === 'logout') logout();
    else if (value === 'simulation-edit') {
      if (!simulationBusy && simulation.eligible && !simulation.invalid) simulationOpen = true;
    } else if (value === 'simulation') {
      if (simulation.active) void finishSimulation();
      else simulationOpen = true;
    }
    // 'header' / 'account' navigate via their href.
  }

  async function finishSimulation() {
    if (simulationBusy) return;
    simulationBusy = true;
    try {
      await transitionRoleSimulation({
        state: simulation,
        returnTo: page.url.pathname + page.url.search + page.url.hash,
        actions,
      });
    } catch (failure) {
      toastError(simulationErrorMessage(failure));
    } finally {
      simulationBusy = false;
    }
  }

  async function reloadGateway() {
    switching = true;
    wsDisconnect();
    clearScreenCache();
    try {
      await invalidateAll();
      loadHosts();
      void wsConnect();
    } finally {
      switching = false;
    }
  }

  async function switchBuildChannel() {
    if (switching) return;
    const next = activeChannel === 'dev' ? 'prd' : 'dev';
    if (!selectChannel(next)) return;
    if (
      next === 'dev' &&
      (devNeedsAttention || hostsState.hosts?.filter((host) => host.channel === 'dev').length > 1)
    ) {
      await reloadGateway();
      return;
    }
    wsDisconnect();
    void wsConnect();
  }
</script>

<Dropdown
  {items}
  {onSelect}
  onOpenChange={(open) => (menuOpen = open)}
  {placement}
  class="w-56 {placement === 'bottom' ? 'right-0' : ''}"
>
  {#snippet trigger()}
    <span
      class="account-trigger flex items-center justify-center rounded-full hover:opacity-90 transition-opacity duration-[var(--duration-fast)] leading-none"
      aria-label={simulation.active
        ? m.roleSimulation_profile({ role: simulation.roleName ?? simulation.roleKey ?? '' })
        : m.roleSimulation_profileDefault()}
    >
      <span class="sr-only"
        >{simulation.active
          ? m.roleSimulation_profile({ role: simulation.roleName ?? simulation.roleKey ?? '' })
          : m.roleSimulation_profileDefault()}</span
      >
      <span class="account-avatar" aria-hidden="true">
        <UserAvatar name={displayName} {email} src={avatarUrl} size={28} />
        {#if simulation.active}
          <span class="simulation-badge" data-role-simulation-badge>
            <KeyRound size={iconSizes.xs} />
          </span>
        {/if}
      </span>
    </span>
  {/snippet}

  {#snippet item({ item: it })}
    {#if it.value === 'header'}
      <span class="flex items-center justify-between gap-2 w-full">
        <span class="min-w-0">
          <span class="block text-sm font-semibold text-foreground truncate">{displayName}</span>
          <span class="block text-[length:var(--font-size-label)] text-muted truncate">{email}</span
          >
        </span>
        {#if role}
          <span
            class="shrink-0 text-[length:var(--font-size-telemetry)] font-medium px-1.5 py-0.5 rounded bg-accent/15 text-link border border-accent/20 uppercase tracking-wide"
          >
            {role}
          </span>
        {/if}
      </span>
    {:else if it.value === 'simulation-edit'}
      <span class="simulation-current">
        <span class="simulation-dot" aria-hidden="true"></span>
        <span class="min-w-0 flex-1">
          <span class="block t-caption simulation-caption">{m.roleSimulation_as()}</span>
          <span class="block t-body font-medium simulation-role"
            >{simulation.roleName ?? simulation.roleKey}</span
          >
        </span>
        <ChevronRight size={iconSizes.sm} class="simulation-chevron" aria-hidden="true" />
      </span>
    {:else if it.value === 'simulation' && simulation.active}
      <span class="simulation-finish">
        <Undo2 size={iconSizes.sm} aria-hidden="true" />
        <span>{m.roleSimulation_finish()}</span>
      </span>
    {:else if it.value.startsWith('dev-gateway:')}
      {@const gatewayId = it.value.slice('dev-gateway:'.length)}
      {@const gateway = devGateways.find((choice) => choice.id === gatewayId)}
      {@const observed = status[gatewayId]}
      <span class="min-w-0 flex-1">
        <span class="block t-body">{it.label}</span>
        <span class="block t-caption">
          {observed?.answers === false
            ? m.hosts_devNotAnswering()
            : observed?.answers === true
              ? m.hosts_devAnswering({ version: observed.version ?? m.hosts_devVersionUnknown() })
              : m.hosts_devChecking()}
          {#if gateway?.serverId === hostsState.activeHostId}
            · {m.hosts_devSelected()}
          {/if}
        </span>
      </span>
    {:else if it.value === 'language' || it.value === 'build-channel'}
      {@const Icon = it.icon}
      <Icon size={iconSizes.sm} class="text-muted-foreground" />
      <span class="flex-1">{it.label}</span>
      <span
        class="text-[length:var(--font-size-telemetry)] font-mono font-medium px-1.5 py-0.5 rounded bg-bg3 border border-border"
      >
        {it.value === 'language' ? locale.current.toUpperCase() : activeChannel?.toUpperCase()}
      </span>
    {:else}
      {@const Icon = it.icon}
      {#if Icon}<Icon
          size={iconSizes.sm}
          class={it.danger ? 'text-destructive' : 'text-muted-foreground'}
        />{/if}
      <span class="flex-1">{it.label}</span>
    {/if}
  {/snippet}
</Dropdown>

{#if simulation.eligible && !simulation.invalid}
  <RoleSimulationDialog bind:open={simulationOpen} state={simulation} />
{/if}

<style>
  .account-trigger {
    min-width: var(--control-height-md);
    min-height: var(--control-height-md);
  }
  .account-avatar {
    position: relative;
    display: inline-flex;
  }
  .simulation-badge {
    position: absolute;
    inset-block-start: calc(-1 * var(--space-1));
    inset-inline-end: calc(-1 * var(--space-1));
    display: grid;
    place-items: center;
    width: var(--space-4);
    height: var(--space-4);
    padding: var(--space-0-5);
    border: calc(var(--space-0-5) / 2) solid var(--color-canvas);
    border-radius: var(--radius-full);
    background: color-mix(in srgb, var(--color-warning-fg) 45%, var(--color-canvas));
    color: var(--color-text-primary);
    pointer-events: none;
  }
  .simulation-badge :global(svg) {
    width: 100%;
    height: 100%;
  }
  @media (pointer: coarse) {
    .account-trigger {
      min-width: var(--control-height-touch);
      min-height: var(--control-height-touch);
    }
  }
  .simulation-current {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-width: 0;
    min-height: var(--control-height-touch);
  }
  .simulation-dot {
    width: var(--space-1);
    height: var(--space-1);
    flex: none;
    border-radius: var(--radius-full);
    background: var(--color-warning-fg);
  }
  .simulation-caption,
  .simulation-current :global(.simulation-chevron) {
    color: var(--color-text-tertiary);
  }
  .simulation-role {
    overflow-wrap: anywhere;
    color: var(--color-text-primary);
  }
  .simulation-finish {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-width: 0;
    color: var(--color-warning-fg);
  }
</style>
