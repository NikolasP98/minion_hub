<script lang="ts">
  import { onDestroy } from 'svelte';
  import { captureChannelConfigOwner } from './channel-config-owner';
  import type { ChannelType } from '$lib/types/channels';
  import { CHANNEL_TYPE_LABELS } from '$lib/types/channels';
  import { sendRequest } from '$lib/services/gateway.svelte';
  import { configState, loadBaseHash } from '$lib/state/config/config.svelte';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import WhatsAppQrPairing from './WhatsAppQrPairing.svelte';
  import {
    WIZARD_INTENTS,
    MEMBER_MODE_CHANNELS,
    defaultDmPolicy,
    wizardSteps,
    type DmPolicy,
    type WizardIntent,
    type WizardStep,
  } from './wizard-intent';
  import ChannelAssignmentPicker from './ChannelAssignmentPicker.svelte';
  import ChannelSyncStatus from './ChannelSyncStatus.svelte';
  import { findHistorySync, findHubSync } from '$lib/state/gateway';
  import { CircleCheck, CircleX, Eye, EyeOff } from 'lucide-svelte';
  import { Button, Input, Select, iconSizes } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';

  interface Props {
    serverId: string;
    channelType: ChannelType;
    /** Where the wizard was opened from — the trigger carries the intent.
     *  'operator' = wiring a business channel for the org (default, unchanged).
     *  'personal' = a person connecting their OWN account (/account/connections). */
    intent?: WizardIntent;
    onclose: () => void;
  }
  let { serverId, channelType, intent = 'operator', onclose }: Props = $props();

  type Step = WizardStep | 'done';
  let step = $state<Step>('connect');
  const mode = $derived(WIZARD_INTENTS[intent]);
  /** Steps for THIS intent + channel (WhatsApp gains a terminal `sync`). */
  const steps = $derived(wizardSteps(intent, channelType));

  // Step 1 state
  let token = $state('');
  let revealToken = $state(false);
  let verifying = $state(false);
  let verifyError = $state<string | null>(null);
  let verified = $state<
    | { kind: 'telegram'; username: string; firstName: string; id: number; token: string }
    | { kind: 'discord'; username: string; appName?: string; id: string; token: string }
    | { kind: 'whatsapp'; phone: string }
    | null
  >(null);

  /** Live history-sync for the account just paired, straight off channels.status. */
  const sync = $derived(
    findHistorySync(channelType, verified?.kind === 'whatsapp' ? verified.phone : null),
  );
  const delivery = $derived(
    findHubSync(channelType, verified?.kind === 'whatsapp' ? verified.phone : null),
  );

  // Step 2 state
  let label = $state('');
  // Seeded once from the intent, then user-editable (operator mode) — a $derived
  // here would wipe the operator's choice on every re-render.
  // svelte-ignore state_referenced_locally
  let dmPolicy = $state<DmPolicy>(defaultDmPolicy(intent, channelType));

  // Step 3 state
  type SetupAttempt = {
    isCurrent: () => boolean;
    accountId: string;
    label: string;
    patch: Record<string, unknown>;
  };
  let committedChannel = $state.raw<(SetupAttempt & { id: string }) | null>(null);
  let committing = $state(false);
  let retired = false;
  onDestroy(() => {
    retired = true;
  });

  async function verifyTelegram() {
    const verifiedToken = token;
    verifying = true;
    verifyError = null;
    try {
      const res = (await sendRequest('channels.telegram.validateToken', {
        token: verifiedToken,
      })) as
        | { ok: boolean; bot?: { id: number; username: string; firstName: string }; error?: string }
        | undefined;
      if (!res?.ok || !res.bot) {
        verifyError = res?.error ?? m.channelWizard_tokenInvalid();
        return;
      }
      verified = { kind: 'telegram', ...res.bot, token: verifiedToken };
      label = res.bot.username;
    } catch (e) {
      verifyError = (e as Error).message ?? m.channelWizard_tokenInvalid();
    } finally {
      verifying = false;
    }
  }

  async function verifyDiscord() {
    const verifiedToken = token;
    verifying = true;
    verifyError = null;
    try {
      const res = (await sendRequest('channels.discord.validateToken', {
        token: verifiedToken,
      })) as
        | {
            ok: boolean;
            bot?: { id: string; username: string };
            application?: { id: string; name: string };
            error?: string;
          }
        | undefined;
      if (!res?.ok || !res.bot) {
        verifyError = res?.error ?? m.channelWizard_tokenInvalid();
        return;
      }
      verified = {
        kind: 'discord',
        id: res.bot.id,
        username: res.bot.username,
        appName: res.application?.name,
        token: verifiedToken,
      };
      label = res.bot.username;
    } catch (e) {
      verifyError = (e as Error).message ?? m.channelWizard_tokenInvalid();
    } finally {
      verifying = false;
    }
  }

  function handleWhatsAppPaired(phone: string) {
    verified = { kind: 'whatsapp', phone };
    label = phone;
    step = 'name';
  }

  /** Map the wizard's dmPolicy choice to the DB's replies/allowFrom columns —
   *  same derivation ChannelCard's behavior selector uses (replies checked FIRST,
   *  it's the master kill-switch; allowFrom only matters when replies:'bound'). */
  function accessFieldsFor(policy: DmPolicy): {
    replies: 'none' | 'bound';
    allowFrom: string[];
    memberAgents?: boolean;
  } {
    if (policy === 'disabled') return { replies: 'none', allowFrom: [] };
    if (policy === 'members') return { replies: 'bound', allowFrom: [], memberAgents: true };
    if (policy === 'open') return { replies: 'bound', allowFrom: ['*'] };
    return { replies: 'bound', allowFrom: [] }; // 'pairing' — closed until a sender pairs
  }

  /** config.patch needs a baseHash — and ONLY a baseHash, so this asks for
   *  config.get alone (loadBaseHash). Going through loadConfig() also fired
   *  config.schema, whose gateway-side work regularly exceeds 8s and queued
   *  config.get behind it on the same socket until it timed out too.
   *  The retry covers the other real case: the socket is down for a few seconds
   *  after any gateway restart, including the one a fresh pairing triggers. */
  async function ensureBaseHash(): Promise<boolean> {
    if (configState.baseHash) return true;
    if (await loadBaseHash()) return true;
    await new Promise((r) => setTimeout(r, 2000));
    return !!(await loadBaseHash());
  }

  function setupAttempt(verifiedAccount: NonNullable<typeof verified>): SetupAttempt {
    const owner = captureChannelConfigOwner(channelType);
    const selectedServer = serverId;
    const selectedType = channelType;
    const selectedIntent = intent;
    const accountId =
      verifiedAccount.kind === 'whatsapp' ? verifiedAccount.phone : String(verifiedAccount.id);
    // Only transport fields belong in gateway.json. The Hub row owns access policy.
    const accountPatch: Record<string, unknown> = { name: label };
    if (verifiedAccount.kind === 'telegram') accountPatch.botToken = verifiedAccount.token;
    if (verifiedAccount.kind === 'discord') accountPatch.token = verifiedAccount.token;
    return {
      isCurrent: () =>
        !retired &&
        owner() &&
        selectedServer === serverId &&
        selectedType === channelType &&
        selectedIntent === intent,
      accountId,
      label,
      patch: { channels: { [selectedType]: { accounts: { [accountId]: accountPatch } } } },
    };
  }

  async function commitVerified(verifiedAccount: NonNullable<typeof verified>) {
    const attempt = committedChannel ?? setupAttempt(verifiedAccount);
    const { isCurrent, accountId, label: savedLabel, patch } = attempt;
    if (!isCurrent()) return;
    const loaded = await ensureBaseHash();
    if (!isCurrent()) return;
    if (!loaded) {
      // loadBaseHash() stores the cause in configState.loadError — surface it
      // instead of the generic string, which sent us chasing the wrong bug twice.
      toastError(
        'Save failed',
        conn.connected
          ? (configState.loadError ?? 'Could not load config.')
          : 'Lost the gateway connection — reconnect and try again.',
      );
      return;
    }
    // 1) DB create FIRST (access fields live here now — Phase 4). If this fails,
    // no gateway.json account is written, so nothing is left half-configured.
    const { replies, allowFrom, memberAgents } = accessFieldsFor(dmPolicy);
    try {
      if (!committedChannel) {
        const res = await fetch(`/api/servers/${serverId}/channels`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: channelType,
            label: savedLabel,
            accountId,
            replies,
            allowFrom,
            ...(memberAgents ? { memberAgents } : {}),
            personal: mode.personal,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          id?: string;
          error?: string;
        };
        if (!res.ok || data.ok === false || !data.id) {
          throw new Error(data.error ?? `HTTP ${res.status}`);
        }
        if (!isCurrent()) return;
        committedChannel = { ...attempt, id: data.id };
      }
    } catch (e) {
      if (isCurrent()) toastError('Save failed', e instanceof Error ? e.message : 'Unknown error');
      return;
    }
    if (!isCurrent()) return;

    // 2) Patch the same verified account for every retry of this Hub row.
    try {
      const result = (await sendRequest('config.patch', {
        raw: JSON.stringify(patch),
        baseHash: configState.baseHash,
        note: `Create ${channelType}:${accountId} via Hub wizard`,
      })) as { reloadMode?: string } | undefined;
      void result; // reloadMode is informational — restart happens in background; user still advances to Step 3
      if (!isCurrent()) return;
      await loadBaseHash(); // refresh baseHash for any follow-up patch (schema not needed)
      if (!isCurrent()) return;
      toastSuccess(`Created ${CHANNEL_TYPE_LABELS[channelType]}: ${savedLabel}`);
      step = steps.includes('assign') ? 'assign' : steps.includes('sync') ? 'sync' : 'done';
    } catch (e) {
      if (!isCurrent()) return;
      await loadBaseHash(); // refresh baseHash so a retry isn't stale
      if (isCurrent()) toastError('Save failed', (e as Error).message);
    }
  }

  async function commit() {
    const verifiedAccount = verified;
    if (!verifiedAccount || committing) return;
    committing = true;
    try {
      await commitVerified(verifiedAccount);
    } finally {
      committing = false;
    }
  }

  function startVerify() {
    if (verifying || committedChannel) return;
    if (channelType === 'telegram') verifyTelegram();
    else if (channelType === 'discord') verifyDiscord();
  }
</script>

<div class="bg-card border border-border rounded-lg p-5 space-y-4">
  <!-- Stepper -->
  <div class="flex items-center gap-2 text-xs">
    {#each steps as s, i}
      <div
        class="flex items-center gap-1.5
                {step === s ? 'text-foreground font-semibold' : 'text-muted-foreground'}"
      >
        <span
          class="w-5 h-5 rounded-full flex items-center justify-center text-xs
                    {step === s ? 'bg-accent text-accent-foreground' : 'bg-bg3'}">{i + 1}</span
        >
        {#if s === 'connect'}{m.channelWizard_stepConnect()}{/if}
        {#if s === 'name'}{m.channelWizard_stepName()}{/if}
        {#if s === 'assign'}{m.channelWizard_stepAssign()}{/if}
        {#if s === 'sync'}{m.channelWizard_stepSync()}{/if}
      </div>
      {#if i < steps.length - 1}<span class="text-muted-strong">›</span>{/if}
    {/each}
  </div>

  <!-- Step 1: Connect -->
  {#if step === 'connect'}
    {#if channelType === 'whatsapp'}
      <p class="text-xs text-muted-foreground">{m.channelWizard_whatsappHint()}</p>
      <WhatsAppQrPairing
        channelId="pending"
        {serverId}
        onpaired={(phone: string) => handleWhatsAppPaired(phone)}
      />
    {:else if !verified}
      <p class="text-xs text-muted-foreground">
        {channelType === 'telegram'
          ? m.channelWizard_telegramHint()
          : m.channelWizard_discordHint()}
      </p>
      <div class="relative">
        <input
          type={revealToken ? 'text' : 'password'}
          bind:value={token}
          placeholder="Token"
          class="w-full bg-bg border border-border rounded-md px-3 py-2 pr-9 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-focus-ring"
          autocomplete="off"
          onkeydown={(e) => {
            if (e.key === 'Enter' && token && !verifying) startVerify();
          }}
        />
        <Button
          variant="ghost"
          size="icon"
          type="button"
          class="absolute right-0.5 top-1/2 -translate-y-1/2"
          onclick={() => (revealToken = !revealToken)}
          aria-label={revealToken ? m.a11y_hide_token() : m.a11y_show_token()}
        >
          {#if revealToken}<EyeOff size={iconSizes.sm} />{:else}<Eye size={iconSizes.sm} />{/if}
        </Button>
      </div>
      {#if verifyError}
        <div class="flex items-start gap-2 text-xs text-destructive">
          <CircleX size={iconSizes.sm} class="shrink-0 mt-0.5" />
          <span>{verifyError}</span>
        </div>
      {/if}
      <Button
        type="button"
        variant="primary"
        loading={verifying}
        disabled={!token}
        onclick={startVerify}
      >
        {verifying ? m.channelWizard_verifying() : m.channelWizard_verifyToken()}
      </Button>
    {:else}
      <!-- Confirmation card -->
      <div class="flex items-start gap-3 p-3 bg-success/10 border border-success/30 rounded-md">
        <CircleCheck size={18} class="text-success shrink-0 mt-0.5" />
        <div class="flex-1 min-w-0 text-xs space-y-0.5">
          <p class="font-semibold text-foreground">{m.channelWizard_verified()}</p>
          {#if verified.kind === 'telegram'}
            <p class="text-muted-foreground">
              @{verified.username} · {verified.firstName} · id {verified.id}
            </p>
          {:else if verified.kind === 'discord'}
            <p class="text-muted-foreground">
              {verified.username} · id {verified.id}{#if verified.appName}
                · app
                {verified.appName}{/if}
            </p>
          {/if}
        </div>
        <Button
          variant="outline"
          size="sm"
          onclick={() => {
            verified = null;
            verifyError = null;
          }}
        >
          {m.channelWizard_retry()}
        </Button>
      </div>
      <div class="flex gap-2">
        <Button type="button" variant="primary" onclick={() => (step = 'name')}>
          {m.channelWizard_next()}
        </Button>
        <Button type="button" variant="secondary" onclick={onclose}>
          {m.channelWizard_close()}
        </Button>
      </div>
    {/if}

    <!-- Step 2: Name -->
  {:else if step === 'name'}
    <div class="space-y-3">
      <Input
        id="wizard-label"
        type="text"
        label="Label"
        bind:value={label}
        disabled={committing || !!committedChannel}
      />
      {#if mode.asksDmPolicy}
        <div>
          <label
            id="wizard-dm-label"
            for="wizard-dm"
            class="text-xs font-medium text-muted-foreground block mb-1">DM policy</label
          >
          <Select
            labelledBy="wizard-dm-label"
            id="wizard-dm"
            bind:value={dmPolicy}
            size="md"
            disabled={committing || !!committedChannel}
          >
            {#if MEMBER_MODE_CHANNELS.includes(channelType)}
              <option value="members">{m.channelWizard_dmMembers()}</option>
            {/if}
            <option value="open">open — anyone can DM</option>
            <option value="pairing">pairing — must pair first</option>
            <option value="disabled">disabled — DMs disabled</option>
          </Select>
        </div>
      {/if}
    </div>
    <div class="flex gap-2">
      <Button
        type="button"
        variant="secondary"
        onclick={() => (step = 'connect')}
        disabled={committing || !!committedChannel}
      >
        {m.channelWizard_back()}
      </Button>
      <Button
        type="button"
        variant="primary"
        onclick={commit}
        disabled={!label}
        loading={committing}
      >
        {committing ? m.channelWizard_saving() : m.channelWizard_next()}
      </Button>
    </div>
    {#if committing}
      <p class="text-xs text-muted-foreground" role="status" aria-live="polite">
        {m.channelWizard_savingHint()}
      </p>
    {/if}

    <!-- Step 3: Assign -->
  {:else if step === 'assign' && committedChannel?.isCurrent()}
    <div>
      <h4 class="text-xs font-semibold uppercase tracking-wider mb-2">
        {m.channelWizard_stepAssign()}
      </h4>
      <ChannelAssignmentPicker {serverId} channelId={committedChannel.id} />
    </div>
    {#if steps.includes('sync')}
      <Button type="button" variant="primary" onclick={() => (step = 'sync')}>
        {m.channelWizard_next()}
      </Button>
    {:else}
      <Button type="button" variant="primary" onclick={onclose}>
        {m.channelWizard_finish()}
      </Button>
    {/if}

    <!-- Terminal Sync step — pairing is the START of the work. WhatsApp keeps
             streaming history from the PHONE for minutes; closing this dialog does
             not stop it, and a sleeping phone stalls it. -->
  {:else if step === 'sync'}
    <div class="flex items-start gap-3 p-3 bg-success/10 border border-success/30 rounded-md">
      <CircleCheck size={iconSizes.md} class="text-success shrink-0 mt-0.5" />
      <p class="text-xs text-foreground">
        {m.channelWizard_linkedAccount({ account: label })}
      </p>
    </div>
    <ChannelSyncStatus
      {sync}
      {delivery}
      {serverId}
      accountId={verified?.kind === 'whatsapp' ? verified.phone : null}
    />
    <Button type="button" variant="primary" onclick={onclose}>
      {m.channelSync_doneKeepSyncing()}
    </Button>

    <!-- Done (personal intent — no assign step) -->
  {:else if step === 'done'}
    <div class="flex items-start gap-3 p-3 bg-success/10 border border-success/30 rounded-md">
      <CircleCheck size={iconSizes.sm} class="text-success shrink-0 mt-0.5" />
      <p class="text-xs text-foreground">{m.channelWizard_verified()} · {label}</p>
    </div>
    <Button type="button" variant="primary" onclick={onclose}>
      {m.channelWizard_finish()}
    </Button>
  {/if}
</div>
