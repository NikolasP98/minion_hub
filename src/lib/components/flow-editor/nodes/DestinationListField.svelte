<script lang="ts">
  import { iconSizes, Button, Select } from '$lib/components/ui';
  import type {
    DestinationListValue,
    ChannelDestination,
  } from '$lib/state/features/flow-editor.svelte';
  import { conn } from '$lib/state/gateway';
  import {
    channelPlugins,
    ensureChannelPlugins,
    ensureChannelStatus,
    ensureRegisteredIdentities,
    accountsFor,
    identitiesFor,
  } from '$lib/state/features/channel-sources.svelte';
  import { Plus, Trash2, User, Pencil } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';
  import { isChannelOff, pluginNavState } from '$lib/state/plugin-nav.svelte';

  // Controlled field: parent owns the value (node data for the built-in Channel
  // node, or a `config[key]` slot for a `destination-list` plugin field).
  let {
    value,
    onChange,
  }: { value: DestinationListValue; onChange: (v: DestinationListValue) => void } = $props();

  const channel = $derived(value.channel ?? '');
  const destinations = $derived(Array.isArray(value.destinations) ? value.destinations : []);

  const channels = $derived(channelPlugins());
  const accounts = $derived(accountsFor(channel));
  const registered = $derived(identitiesFor(channel));
  const channelOff = $derived(!!channel && isChannelOff(channel));

  $effect(() => {
    if (!conn.connected) return;
    void ensureChannelPlugins();
    void ensureChannelStatus();
  });
  // Registered identities come from the hub DB (not the gateway) — load once.
  $effect(() => {
    void ensureRegisteredIdentities();
  });

  // ── Per-channel address hints (Custom mode) ─────────────────────────────────
  const HINTS: Record<string, { placeholder: string; hint: string }> = {
    whatsapp: {
      placeholder: '+51922286663',
      hint: 'Phone number in E.164 (with +country code) or WhatsApp JID',
    },
    telegram: { placeholder: '123456789', hint: 'Numeric chat ID (or @username)' },
    discord: { placeholder: '123456789012345678', hint: 'User ID or channel ID (snowflake)' },
  };
  const hint = $derived(
    HINTS[channel] ?? { placeholder: 'destination id', hint: 'Channel-specific address' },
  );

  // ── Mutations ───────────────────────────────────────────────────────────────
  function setChannel(next: string) {
    if (isChannelOff(next)) return;
    // Reset account + registered destinations: they're channel-specific.
    onChange({
      ...value,
      channel: next,
      accountId: undefined,
      destinations: destinations.map((d) =>
        d.kind === 'user' ? { ...d, to: '', label: undefined } : d,
      ),
    });
  }
  function setAccount(accountId: string) {
    onChange({ ...value, accountId: accountId || undefined });
  }
  function patchDest(i: number, patch: Partial<ChannelDestination>) {
    onChange({
      ...value,
      destinations: destinations.map((d, idx) => (idx === i ? { ...d, ...patch } : d)),
    });
  }
  function addDest() {
    onChange({
      ...value,
      destinations: [...destinations, { kind: 'custom', to: '' } as ChannelDestination],
    });
  }
  function removeDest(i: number) {
    onChange({ ...value, destinations: destinations.filter((_, idx) => idx !== i) });
  }
  function pickRegistered(i: number, picked: string) {
    const entry = registered.find((e) => e.to === picked);
    patchDest(i, { to: picked, label: entry?.label ?? picked });
  }
</script>

<div class="flex flex-col gap-3">
  <!-- Channel selector -->
  <div class="flex flex-col gap-1">
    <label
      id="ch-channel-label"
      for="ch-channel"
      class="text-[length:var(--font-size-caption)] font-medium text-foreground">Channel</label
    >
    <Select
      labelledBy="ch-channel-label"
      size="sm"
      id="ch-channel"
      class="text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground capitalize"
      fieldClass="w-full"
      value={channelOff ? '' : channel}
      onchange={(value) => setChannel(String(value))}
    >
      <option value="" disabled>{m.flowcfg_selectChannel()}</option>
      {#each channels as c (c.id)}
        <option value={c.id}>{c.label}</option>
      {/each}
      {#if channel && !channelOff && !channels.some((c) => c.id === channel)}
        <option value={channel}>{channel}</option>
      {/if}
    </Select>
  </div>

  {#if channelOff}
    <p class="t-caption" data-plugin-still-sends>
      {pluginNavState.off === null ? m.plugin_channels_unavailable() : m.plugin_flow_may_send()}
    </p>
  {:else}
    <!-- Sending account (linked accounts only — no free text) -->
    <div class="flex flex-col gap-1">
      <label
        id="ch-account-label"
        for="ch-account"
        class="text-[length:var(--font-size-caption)] font-medium text-foreground"
        >Sending account</label
      >
      <Select
        labelledBy="ch-account-label"
        size="sm"
        id="ch-account"
        class="text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground disabled:opacity-50"
        fieldClass="w-full"
        value={value.accountId ?? ''}
        disabled={!channel}
        onchange={(next) => setAccount(String(next))}
      >
        <option value="">{m.flowcfg_anyLinkedAccount()}</option>
        {#each accounts as a (a.accountId)}
          <option value={a.accountId}
            >{a.label}{a.phone && a.phone !== a.label ? ` · ${a.phone}` : ''}{a.connected
              ? ''
              : ' — offline'}</option
          >
        {/each}
        {#if value.accountId && !accounts.some((a) => a.accountId === value.accountId)}
          <option value={value.accountId}>{value.accountId}</option>
        {/if}
      </Select>
      {#if channel && accounts.length === 0}
        <p
          class="text-[length:var(--font-size-telemetry)] text-[var(--color-warning-fg)]/80 leading-snug"
        >
          No linked account for {channel}. Link one in
          <span class="text-foreground">Settings → Channels</span> — the gateway can't send without it.
        </p>
      {/if}
    </div>

    <!-- Destinations -->
    <div class="flex items-center justify-between pt-1">
      <span class="text-[length:var(--font-size-caption)] font-semibold text-foreground"
        >Destinations</span
      >
      <Button
        variant="ghost"
        class="flex items-center gap-1 text-[length:var(--font-size-telemetry)] text-link hover:text-link/80 transition-colors disabled:opacity-40"
        onclick={addDest}
        disabled={!channel}
        title={channel ? m.flowcfg_addDestination() : m.flowcfg_pickChannelFirst()}
      >
        <Plus size={iconSizes.xs} />
        {m.common_add()}
      </Button>
    </div>

    {#if !channel}
      <p class="text-[length:var(--font-size-telemetry)] text-muted">
        {m.flowcfg_chooseChannelToAdd()}
      </p>
    {:else if destinations.length === 0}
      <p class="text-[length:var(--font-size-telemetry)] text-muted">
        {m.flowcfg_noDestinationsYet()}
      </p>
    {/if}

    <div class="flex flex-col gap-2">
      {#each destinations as d, i (i)}
        <div class="border border-border rounded-lg p-2 flex flex-col gap-1.5 bg-bg3/40">
          <div class="flex items-center justify-between">
            <!-- Mode toggle: registered user vs custom -->
            <div class="flex items-center rounded-md bg-bg3 border border-border overflow-hidden">
              <Button
                variant="ghost"
                class="flex items-center gap-1 px-2 py-0.5 text-[length:var(--font-size-telemetry)] {d.kind ===
                'user'
                  ? 'bg-[color-mix(in_srgb,var(--color-cyan)_25%,transparent)] text-[var(--color-cyan)]'
                  : 'text-muted hover:text-foreground'}"
                onclick={() => patchDest(i, { kind: 'user', to: '' })}
                title={m.flowcfg_pickLinkedUser()}
              >
                <User size={iconSizes.xs} />
                {m.flowcfg_registered()}
              </Button>
              <Button
                variant="ghost"
                class="flex items-center gap-1 px-2 py-0.5 text-[length:var(--font-size-telemetry)] {d.kind ===
                'custom'
                  ? 'bg-[color-mix(in_srgb,var(--color-cyan)_25%,transparent)] text-[var(--color-cyan)]'
                  : 'text-muted hover:text-foreground'}"
                onclick={() => patchDest(i, { kind: 'custom' })}
                title={m.flowcfg_enterAddressManually()}
              >
                <Pencil size={iconSizes.xs} />
                {m.flowcfg_custom()}
              </Button>
            </div>
            <Button
              variant="ghost"
              class="text-muted/60 hover:text-[var(--color-danger-fg)] transition-colors"
              onclick={() => removeDest(i)}
              title={m.flowcfg_removeDestination()}
              aria-label={m.flowcfg_removeDestination()}
            >
              <Trash2 size={iconSizes.xs} />
            </Button>
          </div>

          {#if d.kind === 'user'}
            {#if registered.length === 0}
              <p
                class="text-[length:var(--font-size-telemetry)] text-[var(--color-warning-fg)]/80 leading-snug"
              >
                No one has linked their {channel || 'channel'} account yet. Switch to
                <span class="text-foreground">Custom</span>, or link an account in Settings.
              </p>
            {:else}
              <Select
                ariaLabel={m.common_recipient()}
                size="sm"
                class="text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground"
                fieldClass="w-full"
                value={d.to}
                onchange={(next) => pickRegistered(i, String(next))}
              >
                <option value="" disabled>{m.flowcfg_selectRegisteredUser()}</option>
                {#each registered as e (e.id)}
                  <option value={e.to}>{e.label}{e.verified ? '' : ' (unverified)'}</option>
                {/each}
              </Select>
            {/if}
          {:else}
            <input
              type="text"
              class="w-full text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground font-mono"
              placeholder={hint.placeholder}
              value={d.to}
              oninput={(e) => patchDest(i, { to: (e.target as HTMLInputElement).value })}
            />
            <input
              type="text"
              class="w-full text-[length:var(--font-size-caption)] bg-bg3 border border-border rounded px-2 py-1 text-foreground"
              placeholder={m.flowcfg_labelOptional()}
              value={d.label ?? ''}
              oninput={(e) =>
                patchDest(i, { label: (e.target as HTMLInputElement).value || undefined })}
            />
            <p class="text-[length:var(--font-size-telemetry)] text-muted leading-snug">
              {hint.hint}
            </p>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>
