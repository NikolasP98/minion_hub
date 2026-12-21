<script lang="ts">
  import { isChannelOff, isPluginOff, pluginNavState } from '$lib/state/plugin-nav.svelte';
  import * as m from '$lib/paraglide/messages';
  import { invalidate } from '$app/navigation';
  import { sendRequest } from '$lib/services/gateway.svelte';
  import { PLUGIN_RPC, gatewayMethodAllowed } from '$lib/services/gateway/platform-admin-methods';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { hostsState } from '$lib/state/features/hosts.svelte';
  import { toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import WhatsAppQrPairing from '$lib/components/channels/WhatsAppQrPairing.svelte';
  import WhatsAppClaimCard from '$lib/components/users/WhatsAppClaimCard.svelte';
  import TelegramClaimCard from '$lib/components/users/TelegramClaimCard.svelte';
  import {
    deriveWhatsAppAccountState,
    matchClaimedAccount,
  } from '$lib/components/users/channel-account-state';
  import ChannelSetupWizard from '$lib/components/channels/ChannelSetupWizard.svelte';
  import ChannelSyncStatus from '$lib/components/channels/ChannelSyncStatus.svelte';
  import { findHistorySync, findHubSync, gw, isSyncActive } from '$lib/state/gateway';
  import PluginSlotHost from '$lib/plugins/PluginSlotHost.svelte';
  import type { Theme } from '$lib/plugins/bridge-protocol';
  import type { ChannelPluginInfo } from '$lib/types/channel-link';
  import { Plug, RefreshCw, Settings as SettingsIcon, ChevronDown } from 'lucide-svelte';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import { visibleLinkPlugins } from '$lib/components/channels/channel-href';
  import { hasFeature } from '$lib/access/premium';
  import { BRAND_ICON_SET, PLUGIN_ICON_MAP } from '$lib/plugins/icon-map';
  import { Puzzle } from 'lucide-svelte';
  import { iconSizes, Button } from '$lib/components/ui';
  import { Dialog } from '$lib/components/ui/foundations';

  type Identity = {
    id: string;
    source?: 'turso' | 'supabase';
    provider: string;
    kind: 'oauth' | 'channel';
    externalId: string;
    displayName: string | null;
    verifiedAt: number | null;
  };

  let { userId, identities }: { userId: string; identities: Identity[] } = $props();

  const channelIdentities = $derived(identities.filter((i) => i.kind === 'channel'));

  // WhatsApp + Telegram get dedicated claim cards (OTP / deep-link). The card
  // itself shows the claimed identity, so there is no separate linked list.
  const whatsappIdentity = $derived(
    channelIdentities.find((i) => i.provider === 'whatsapp') ?? null,
  );
  const telegramIdentity = $derived(
    channelIdentities.find((i) => i.provider === 'telegram') ?? null,
  );
  const serverId = $derived(hostsState.activeHostId ?? '');

  // History-sync for THIS person's accounts. Keyed off the claimed identity's
  // external id (the phone/handle) so another org's syncing account can never
  // surface here — the trade-off is that an unclaimed identity shows nothing.
  const whatsappSync = $derived(findHistorySync('whatsapp', whatsappIdentity?.externalId));
  const whatsappDelivery = $derived(findHubSync('whatsapp', whatsappIdentity?.externalId));
  const whatsappAccount = $derived(
    matchClaimedAccount(gw.channels?.channelAccounts?.whatsapp, whatsappIdentity?.externalId),
  );
  const whatsappAccountState = $derived(
    deriveWhatsAppAccountState(!!whatsappIdentity, whatsappAccount),
  );

  // Full-sync wizard (provisions a real channel account + session — distinct
  // from the identity-claim cards above, which only attribute inbound
  // messages and never sync history).
  // The wizard needs a LIVE gateway socket, not just a selected host: it reads
  // config.get / writes config.patch over the WS. Without this gate a disconnected
  // gateway surfaces as a late, opaque "Could not load config" at the last step.
  const canSync = $derived(!!serverId && conn.connected);
  // Spec 045: full sync and the channel plugins need gateway admin — hidden, not
  // locked, for everyone else once the browser stops carrying the shared token.
  const gatewayAdmin = $derived(gatewayMethodAllowed('config.patch'));
  const pluginsAllowed = $derived(gatewayMethodAllowed('channels.plugins.list'));
  let wizardType = $state<'whatsapp' | null>(null);
  function closeWizard() {
    wizardType = null;
  }

  function isClaimChannel(p: ChannelPluginInfo): boolean {
    const hay = `${p.pluginId} ${p.icon ?? ''} ${p.label}`.toLowerCase();
    return hay.includes('whatsapp') || hay.includes('telegram');
  }

  function resolveChannelIcon(icon?: string) {
    if (!icon) return Puzzle;
    if (BRAND_ICON_SET.has(icon)) return null; // use ChannelBrandIcon
    if (PLUGIN_ICON_MAP[icon]) return PLUGIN_ICON_MAP[icon];
    return Puzzle;
  }

  // Compact theme/token snapshot for plugin iframes (only used by `iframe`
  // mode descriptors). Read once — making it reactive would tear down the bridge.
  // svelte-ignore non_reactive_update
  let iframeTheme: Theme = 'light';
  let iframeTokens: Record<string, string> = {};
  if (typeof document !== 'undefined') {
    iframeTheme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    for (const name of Array.from(document.documentElement.style)) {
      if (name.startsWith('--'))
        iframeTokens[name] = document.documentElement.style.getPropertyValue(name).trim();
    }
  }

  let plugins = $state<ChannelPluginInfo[]>([]);
  let loading = $state(false);
  // One attempt per live connection: a failed or empty load must not re-trigger
  // the effect below (a refused call fails synchronously and spun the tab).
  let attempted = $state(false);
  let loadError = $state<string | null>(null);
  let openPluginId = $state<string | null>(null);

  // Everything except WhatsApp/Telegram, which have dedicated connect cards.
  // Spec 043: iframe entries are not rendered for an org without `ai` (R8).
  const otherPlugins = $derived(
    visibleLinkPlugins(
      plugins.filter((p) => !isClaimChannel(p)),
      hasFeature('ai'),
    ),
  );

  // Per-plugin form state for `mode: 'form'` descriptors.
  let formValues = $state<Record<string, Record<string, string>>>({});
  let submitting = $state<string | null>(null);

  async function loadPlugins() {
    if (!conn.connected || !pluginsAllowed) return;
    attempted = true;
    loading = true;
    loadError = null;
    try {
      const res = (await sendRequest('channels.plugins.list', {})) as {
        plugins?: ChannelPluginInfo[];
      } | null;
      plugins = res?.plugins ?? [];
    } catch (e) {
      loadError = e instanceof Error ? e.message : 'Failed to load channel plugins';
    } finally {
      loading = false;
    }
  }

  // Load once per gateway connection; the refresh button retries by hand.
  $effect(() => {
    if (!conn.connected) attempted = false;
  });
  $effect(() => {
    if (conn.connected && pluginsAllowed && !attempted && !loading) void loadPlugins();
  });

  async function unclaim(identity: Identity) {
    const label = identity.provider.charAt(0).toUpperCase() + identity.provider.slice(1);
    if (!confirm(m.usersui_unclaimChannelConfirm({ label }))) return;
    const qs = identity.source ? `?source=${identity.source}` : '';
    const res = await fetch(`/api/users/${userId}/identities/${identity.id}${qs}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      toastSuccess(m.usersui_channelUnclaimed({ label }));
      await invalidate('app:identities');
    } else {
      toastError(m.usersui_disconnectFailed());
    }
  }

  function toggle(pluginId: string) {
    openPluginId = openPluginId === pluginId ? null : pluginId;
  }

  function fieldVal(pluginId: string, key: string): string {
    return formValues[pluginId]?.[key] ?? '';
  }
  function setFieldVal(pluginId: string, key: string, value: string) {
    formValues[pluginId] = { ...(formValues[pluginId] ?? {}), [key]: value };
  }

  async function submitForm(p: ChannelPluginInfo) {
    if (p.link.mode !== 'form') return;
    submitting = p.pluginId;
    try {
      await sendRequest(p.link.submitMethod, formValues[p.pluginId] ?? {}, undefined, PLUGIN_RPC);
      toastSuccess(m.usersui_channelConnected({ label: p.label }));
      formValues[p.pluginId] = {};
      openPluginId = null;
      await invalidate('app:identities');
    } catch (e) {
      toastError(e instanceof Error ? e.message : m.usersui_connectFailed());
    } finally {
      submitting = null;
    }
  }
</script>

<div class="bg-bg2 border border-border rounded-md overflow-hidden">
  <div class="flex items-center justify-between px-3 py-2.5 border-b border-border">
    <div
      class="text-[length:var(--font-size-telemetry)] uppercase tracking-wider text-muted font-semibold"
    >
      {m.usersui_channels()}
    </div>
    {#if conn.connected && pluginsAllowed}
      <Button
        variant="ghost"
        size="xs"
        class="flex items-center gap-1 text-[length:var(--font-size-telemetry)] text-muted hover:text-foreground bg-transparent border-none cursor-pointer"
        onclick={loadPlugins}
        {loading}
        title={m.usersui_refresh()}
      >
        <RefreshCw size={iconSizes.xs} />
        {m.usersui_refresh()}
      </Button>
    {/if}
  </div>

  <!-- Claiming is attribution; only a matching live gateway account is an integration. -->
  <p class="px-3 pt-2.5 pb-1 text-[length:var(--font-size-label)] text-muted-foreground">
    {isChannelOff('whatsapp')
      ? m.usersui_channelLinkingHelpAvailable()
      : m.usersui_channelLinkingHelp()}
  </p>
  {#if pluginNavState.off === null}
    <p class="t-caption px-3 text-muted-foreground">{m.plugin_channels_unavailable()}</p>
  {/if}
  <div class="channel-rows divide-y divide-border/60">
    {#if !isChannelOff('whatsapp')}
      <div data-channel="whatsapp">
        <WhatsAppClaimCard
          {userId}
          identity={whatsappIdentity}
          accountState={whatsappAccountState}
          {canSync}
          onSetupSync={gatewayAdmin ? () => (wizardType = 'whatsapp') : undefined}
          onUnclaim={unclaim}
        />
        {#if isSyncActive(whatsappSync, whatsappDelivery)}
          <div class="px-3 pb-2">
            <ChannelSyncStatus
              sync={whatsappSync}
              delivery={whatsappDelivery}
              {serverId}
              accountId={whatsappIdentity?.externalId}
              compact
            />
          </div>
        {/if}
      </div>
    {/if}
    {#if !isChannelOff('telegram')}
      <div data-channel="telegram">
        <TelegramClaimCard {userId} identity={telegramIdentity} onUnclaim={unclaim} />
      </div>
    {/if}

    {#if conn.connected}
      {#each otherPlugins.filter((plugin) => !isPluginOff(plugin.pluginId)) as p (p.pluginId)}
        {@const isOpen = openPluginId === p.pluginId}
        <div>
          <Button
            variant="ghost"
            size="xs"
            class="channel-row w-full px-3 py-2.5 bg-transparent hover:bg-bg3/30 transition-colors cursor-pointer border-none text-left"
            onclick={() => toggle(p.pluginId)}
          >
            <span class="shrink-0">
              {#if p.icon && BRAND_ICON_SET.has(p.icon)}
                <ChannelBrandIcon channel={p.icon} class="h-4 w-4" />
              {:else}
                {@const IconComp = resolveChannelIcon(p.icon)}
                <IconComp class="h-4 w-4" />
              {/if}
            </span>
            <span class="flex-1 min-w-0">
              <span class="block text-sm text-foreground">{p.label}</span>
              {#if p.description}<span
                  class="block text-[length:var(--font-size-label)] text-muted-foreground truncate"
                  >{p.description}</span
                >{/if}
            </span>
            <span class="text-[length:var(--font-size-label)] text-muted-foreground shrink-0"
              >Connect</span
            >
            <ChevronDown
              size={iconSizes.sm}
              class="text-muted shrink-0 transition-transform {isOpen ? 'rotate-180' : ''}"
            />
          </Button>

          {#if isOpen}
            <div class="px-3 pb-3 pt-1">
              {#if p.link.mode === 'qr'}
                <WhatsAppQrPairing
                  channelId="pending"
                  serverId={hostsState.activeHostId ?? ''}
                  onpaired={async () => {
                    await invalidate('app:identities');
                  }}
                />
              {:else if p.link.mode === 'form'}
                <div class="space-y-2">
                  {#each p.link.fields as f (f.key)}
                    <input
                      type={f.type === 'password' ? 'password' : 'text'}
                      placeholder={f.placeholder ?? f.label}
                      value={fieldVal(p.pluginId, f.key)}
                      oninput={(e) =>
                        setFieldVal(p.pluginId, f.key, (e.currentTarget as HTMLInputElement).value)}
                      class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
                    />
                  {/each}
                  <Button
                    variant="primary"
                    size="sm"
                    class="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md bg-accent text-accent-foreground border-none cursor-pointer hover:opacity-90 disabled:opacity-50"
                    onclick={() => submitForm(p)}
                    loading={submitting === p.pluginId}
                  >
                    <Plug size={iconSizes.xs} />
                    {p.link.submitLabel ?? m.usersui_connectChannel({ label: p.label })}
                  </Button>
                </div>
              {:else if p.link.mode === 'iframe'}
                <div class="h-[420px]">
                  <PluginSlotHost
                    slot="settings.plugins"
                    theme={iframeTheme}
                    tokens={iframeTokens}
                    entries={[
                      {
                        pluginId: p.pluginId,
                        slot: 'settings.plugins',
                        title: p.label,
                        description: p.description ?? '',
                        entrypoint: p.link.entrypoint,
                      },
                    ]}
                  />
                </div>
              {:else}
                <!-- managed -->
                <p class="text-xs text-muted-foreground mb-2">
                  {p.link.note ?? m.usersui_configuredOnGateway()}
                </p>
                {#if p.link.settingsHref}
                  <a
                    href={p.link.settingsHref}
                    class="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md bg-transparent border border-border text-foreground hover:bg-muted/30 no-underline"
                  >
                    <SettingsIcon size={iconSizes.xs} />
                    {m.usersui_openSettings()}
                  </a>
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    {/if}
  </div>

  <!-- Full-sync provisioning wizard (same wizard used by /settings CHANNEL
       ACCOUNTS "Add account" — provisions a channels row + live session). -->
  <Dialog
    open={wizardType !== null && !isChannelOff('whatsapp')}
    title={m.usersui_setupSync()}
    size="md"
    onclose={closeWizard}
  >
    {#if wizardType && !isChannelOff('whatsapp')}
      <ChannelSetupWizard
        {serverId}
        channelType={wizardType}
        intent="personal"
        onclose={closeWizard}
      />
    {/if}
  </Dialog>

  <!-- Footnotes -->
  {#if !conn.connected}
    <p
      class="text-[length:var(--font-size-label)] text-muted-strong px-3 py-2.5 border-t border-border/60"
    >
      {m.usersui_connectGatewayToLinkChannels()}
    </p>
  {:else if loadError}
    <p
      class="text-[length:var(--font-size-label)] text-destructive px-3 py-2.5 border-t border-border/60"
    >
      {loadError}
    </p>
  {/if}
</div>

<style>
  /* Channel header rows carry two lines of content inside a Button whose xs
     size is a fixed 24px control height — release the height and stretch the
     Button's inner slot span so the row lays out (governance: Button slot trap). */
  .channel-rows :global(.channel-row) {
    height: auto;
    white-space: normal;
  }
  .channel-rows :global(button.channel-row > span) {
    width: 100%;
    justify-content: flex-start;
    text-align: left;
    gap: var(--space-3);
  }
</style>
