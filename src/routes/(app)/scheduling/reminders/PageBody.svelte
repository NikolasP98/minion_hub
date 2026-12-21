<script lang="ts">
  import { untrack } from 'svelte';
  import { appLocale } from '$lib/utils/format';
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import {
    BellRing,
    Check,
    X,
    MinusCircle,
    Plus,
    Trash2,
    RefreshCw,
    Sparkles,
    BellOff,
    WifiOff,
    FlaskConical,
  } from 'lucide-svelte';
  import { invalidate } from '$app/navigation';
  import {
    iconSizes,
    PageHeader,
    Card,
    Button,
    Toggle,
    EmptyState,
    Badge,
    NumberInput,
    Select,
  } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import { isChannelOff, pluginNavState } from '$lib/state/plugin-nav.svelte';
  import { channelPluginDisplayName, pluginForChannel } from '$lib/plugins/channel-plugin';
  import { reminderKeepsSending } from '$lib/plugins/plugin-off-senders';
  import * as m from '$lib/paraglide/messages';
  import { createAutosave } from '$lib/records/autosave.svelte';
  import {
    createSaveStatus,
    saveAndRefresh,
    SaveOutcomeError,
  } from '$lib/records/save-status.svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import { hasFeature } from '$lib/access/premium';
  import SaveIndicator from '$lib/records/SaveIndicator.svelte';
  import ReminderTestPhones from '$lib/components/scheduling/ReminderTestPhones.svelte';

  type PageData = Granted<LoadedPageData['scheduling']>;
  let { data }: { data: PageData } = $props();

  type Stage = {
    key: string;
    minutesBefore?: number | null;
    enabled: boolean;
    recipients: 'client' | 'team' | 'both';
  };
  type Chan = { channel: string; accountId: string | null };

  function seedStages(): Stage[] {
    const raw = (data.config?.stages as Array<Record<string, unknown>>) ?? [];
    return raw.map((s) => ({
      key: String(s.key),
      minutesBefore: s.minutesBefore != null ? Number(s.minutesBefore) : undefined,
      enabled: s.enabled !== false,
      recipients: (s.recipients as Stage['recipients']) ?? 'client',
    }));
  }
  function seedChannels(): Chan[] {
    const raw = (data.config?.channels as Chan[] | null) ?? [];
    if (raw.length) return raw.map((c) => ({ channel: c.channel, accountId: c.accountId ?? null }));
    // Back-compat: hoist the legacy single channel/account into the array.
    if (data.config?.accountId || data.config?.channel)
      return [
        { channel: data.config?.channel || 'whatsapp', accountId: data.config?.accountId ?? null },
      ];
    return [];
  }

  // autosave (policy O): the PUT accepts any subset of keys, so each control
  // sends only its own — toggles/selects on change, `fromName` on idle/blur,
  // the stage/channel arrays whenever a row changes. One status → one
  // SaveIndicator in the page header.
  const saveStatus = createSaveStatus();
  async function put(body: Record<string, unknown>, isCurrent: () => boolean = () => true) {
    await saveAndRefresh(
      () =>
        fetchJson('/api/scheduling/reminders/config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      () => invalidate('scheduling:data'),
      isCurrent,
    );
  }
  const enabled = createAutosave({
    committed: () => data.config?.enabled ?? false,
    scope: () => 'scheduling-reminders',
    prepare: (v, current) => () => put({ enabled: v }, current),
    status: saveStatus,
    debounceMs: 0,
  });
  const personalize = createAutosave({
    committed: () => data.config?.personalize ?? true,
    scope: () => 'scheduling-reminders',
    prepare: (v, current) => () => put({ personalize: v }, current),
    status: saveStatus,
    debounceMs: 0,
  });
  const inferConfirmation = createAutosave({
    committed: () => data.config?.inferConfirmation ?? false,
    scope: () => 'scheduling-reminders',
    prepare: (v, current) => () => put({ inferConfirmation: v }, current),
    status: saveStatus,
    debounceMs: 0,
  });
  const fromName = createAutosave({
    committed: () => data.config?.fromName ?? '',
    scope: () => 'scheduling-reminders',
    prepare: (v, current) => () => put({ fromName: v.trim() || null }, current),
    status: saveStatus,
    keepDraftOnError: true,
  });
  // Wait time the agent gives a client who said "no" (spec 139): 1-168 whole hours. An invalid
  // draft is never sent; the range message shows until it is fixed.
  const uid = $props.id();
  const WAIT_MIN = 1;
  const WAIT_MAX = 168;
  const waitHours = createAutosave<number>({
    committed: () => data.config?.negationWaitHours ?? 24,
    scope: () => 'scheduling-reminders',
    prepare: (v, current) => () => put({ negationWaitHours: v }, current),
    status: saveStatus,
    keepDraftOnError: true,
  });
  let waitDraft = $state<string | null>(null);
  const waitText = $derived(waitDraft ?? String(waitHours.value));
  const waitInvalid = $derived(
    waitDraft !== null &&
      !(
        Number.isInteger(Number(waitDraft)) &&
        waitDraft.trim() !== '' &&
        Number(waitDraft) >= WAIT_MIN &&
        Number(waitDraft) <= WAIT_MAX
      ),
  );
  function onWaitInput(e: Event) {
    waitDraft = (e.currentTarget as HTMLInputElement).value;
    if (!waitInvalid) waitHours.value = Number(waitDraft);
  }
  function onWaitBlur() {
    if (!waitInvalid) {
      void waitHours.flush();
      waitDraft = null;
    }
  }

  // svelte-ignore state_referenced_locally
  let stages = $state<Stage[]>(seedStages());
  // svelte-ignore state_referenced_locally
  let channels = $state<Chan[]>(seedChannels());
  let removingSender = $state(false);
  const saveStages = () => {
    const snapshot = $state.snapshot(stages);
    return saveStatus.run(() => put({ stages: snapshot })).catch(() => {});
  };
  const saveChannels = () => {
    const snapshot = $state.snapshot(channels);
    return saveStatus.run(() => put({ channels: snapshot })).catch(() => {});
  };

  // Spec 139 §7: test mode. The banner follows the SAVED list, never an unsaved draft.
  const testPhones = $derived(data.config?.testPhones ?? null);
  const saveTestPhones = (list: string[]) =>
    saveStatus.run(() => put({ testPhones: list.length ? list : null }));

  const counts = $derived(data.activity?.counts ?? { sent: 0, failed: 0, skipped: 0 });
  const recent = $derived(data.activity?.recent ?? []);
  const catalog = $derived(
    (data.channels ?? []).filter((account) => !isChannelOff(account.channel)),
  );
  const offSenders = $derived(
    channels.filter((sender) =>
      pluginNavState.off?.includes(pluginForChannel(sender.channel) ?? ''),
    ),
  );
  const stillSending = $derived(
    reminderKeepsSending({
      enabled: data.config?.enabled ?? false,
      stages: data.config?.stages,
    }),
  );

  // `channelsChecked === null` means the viewer has no channels access.
  const chosenWhatsApp = $derived(
    channels.filter((c) => c.channel === 'whatsapp' && !isChannelOff(c.channel)),
  );
  const unlinkedNames = $derived(
    chosenWhatsApp
      .map((c) => catalog.find((a) => a.channel === c.channel && a.accountId === c.accountId))
      .filter((a): a is NonNullable<typeof a> => !!a && a.linked === false)
      .map((a) => a.name ?? a.phone ?? a.accountId),
  );
  const gatewayUnchecked = $derived(chosenWhatsApp.length > 0 && data.channelsChecked === false);
  const savedSenderMissing = $derived(
    data.channelsChecked === true &&
      channels.some(
        (c) =>
          c.accountId &&
          !isChannelOff(c.channel) &&
          !catalog.some((a) => a.channel === c.channel && a.accountId === c.accountId),
      ),
  );

  const STAGE_LABEL: Record<string, () => string> = {
    confirmation: () => m.sched_rem_stage_confirmation(),
    '24h': () => m.sched_rem_stage_24h(),
    '2h': () => m.sched_rem_stage_2h(),
  };
  const stageLabel = (k: string) => (STAGE_LABEL[k] ?? (() => k))();

  function chanKey(c: { channel: string; accountId: string | null }) {
    return `${c.channel}:${c.accountId ?? ''}`;
  }
  function chanSelected(c: { channel: string; accountId: string | null }) {
    return channels.some((x) => chanKey(x) === chanKey(c));
  }
  function listedSender(c: Chan) {
    return catalog.some((a) => a.channel === c.channel && a.accountId === c.accountId);
  }
  function toggleChannel(c: { channel: string; accountId: string | null }) {
    if (removingSender || isChannelOff(c.channel)) return;
    const k = chanKey(c);
    channels = chanSelected(c)
      ? channels.filter((x) => chanKey(x) !== k)
      : [
          // An unavailable legacy sender on this channel would claim the reminder
          // before the replacement. Drop it only when the user selects a replacement.
          ...channels.filter((x) => x.channel !== c.channel || listedSender(x)),
          { channel: c.channel, accountId: c.accountId },
        ];
    void saveChannels();
  }

  async function removeSender(sender: Chan) {
    if (removingSender) return;
    const remaining = $state.snapshot(channels).filter((item) => chanKey(item) !== chanKey(sender));
    const clearLegacy =
      remaining.length === 0 ||
      (data.config?.channel === sender.channel && data.config?.accountId === sender.accountId);
    removingSender = true;
    try {
      await saveStatus.run(async () => {
        try {
          await put({
            ...(clearLegacy ? { channel: '', accountId: null } : {}),
            channels: remaining,
          });
          channels = remaining;
        } catch (cause) {
          if (cause instanceof SaveOutcomeError && cause.outcome === 'committed-refreshing')
            channels = remaining;
          throw cause;
        }
      });
    } catch {
      // Keep the displayed sender and the shared save status when the write fails.
    } finally {
      removingSender = false;
    }
  }

  function addStage() {
    stages = [
      ...stages,
      { key: `t${Date.now()}`, minutesBefore: 60, enabled: true, recipients: 'client' },
    ];
    void saveStages();
  }
  function removeStage(i: number) {
    stages = stages.filter((_, idx) => idx !== i);
    void saveStages();
  }

  function fmt(iso: string): string {
    return new Date(iso).toLocaleString(appLocale(), { dateStyle: 'medium', timeStyle: 'short' });
  }

  // ── AI preview ──────────────────────────────────────────────────────────
  // Spec 043: personalization and confirmation inference are model calls (`ai.proactive`).
  const aiProactive = $derived(hasFeature('ai.proactive'));
  let previewText = $state('');
  let previewLoading = $state(false);
  async function regenerate() {
    previewLoading = true;
    try {
      const res = await fetch('/api/scheduling/reminders/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stage: 'confirmation',
          personalize: true,
          fromName: fromName.value || null,
        }),
      });
      previewText = res.ok ? ((await res.json()).text ?? '') : '';
    } catch {
      previewText = '';
    } finally {
      previewLoading = false;
    }
  }
  $effect(() => {
    // Attempt once on activation. Empty/refused responses must not schedule
    // another automatic request; the Regenerate button owns explicit retries.
    if (aiProactive && personalize.value) {
      untrack(() => {
        if (!previewText && !previewLoading) void regenerate();
      });
    }
  });
</script>

<svelte:head><title>{m.sched_rem_title()} · {m.nav_scheduling()}</title></svelte:head>

<PageShell
  archetype="form"
  scroll="region"
  labelledBy="scheduling-reminders-title"
  class="scheduling-reminders-surface"
>
  <PageHeader
    documentTitle={false}
    titleId="scheduling-reminders-title"
    title={m.sched_rem_title()}
    subtitle={m.sched_rem_subtitle()}
  >
    {#snippet leading()}
      <BellRing size={iconSizes.md} class="text-link shrink-0" />
    {/snippet}
    {#snippet actions()}
      <SaveIndicator
        status={saveStatus.status}
        message={saveStatus.message}
        onRetry={saveStatus.retry}
        onReview={() => invalidate('scheduling:data')}
      />
    {/snippet}
  </PageHeader>

  <PageBody padding="compact" scroll="region" class="flex flex-col gap-4 max-w-3xl">
    <!-- Enable -->
    <Card padding="lg">
      <p class="text-sm text-[var(--color-muted-foreground)]">{m.sched_rem_autonomy()}</p>
      <div
        class="mt-4 flex items-center justify-between gap-4 pt-3 border-t border-[var(--hairline)]"
      >
        <div>
          <div class="font-medium">{m.sched_rem_enabled()}</div>
          <div class="t-caption">{m.sched_rem_enabled_desc()}</div>
        </div>
        <Toggle
          checked={enabled.value}
          pending={enabled.pending}
          onchange={(v) => (enabled.value = v)}
          size="md"
          ariaLabel={m.sched_rem_enabled()}
        />
      </div>
      {#if enabled.value && !channels.some((c) => c.accountId)}
        <p class="t-caption mt-2" style="color:var(--color-destructive)">
          {m.sched_rem_needs_account()}
        </p>
      {/if}
    </Card>

    {#if testPhones?.length}
      <p class="notice notice-warning" role="status">
        <FlaskConical size={iconSizes.md} />
        <span>{m.sched_rem_notice_test({ count: testPhones.length })}</span>
      </p>
    {/if}

    <!-- Why nothing would be sent right now, each with its next step (spec 139). -->
    {#if !enabled.value}
      <p class="notice notice-warning" role="status">
        <BellOff size={iconSizes.md} />
        <span>{m.sched_rem_notice_off()}</span>
      </p>
    {/if}
    {#if unlinkedNames.length}
      <p class="notice notice-danger" role="status">
        <WifiOff size={iconSizes.md} />
        <span>{m.sched_rem_notice_wa({ name: unlinkedNames.join(', ') })}</span>
      </p>
    {/if}
    {#if gatewayUnchecked}
      <p class="notice notice-warning" role="status">
        <WifiOff size={iconSizes.md} />
        <span>{m.sched_rem_notice_unchecked()}</span>
      </p>
    {/if}

    <!-- Channels -->
    <Card padding="lg">
      <div class="t-label">{m.sched_rem_channels()}</div>
      <p class="t-caption mb-2">{m.sched_rem_channels_help()}</p>
      {#each offSenders as sender (chanKey(sender))}
        <div class="flex items-center gap-2">
          <span class="t-caption" data-plugin-still-sends>
            {stillSending
              ? m.plugin_sender_still_sends({ channel: channelPluginDisplayName(sender.channel) })
              : m.plugin_sender_off()}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={removingSender}
            onclick={() => removeSender(sender)}>{m.plugin_remove_sender()}</Button
          >
        </div>
      {/each}
      {#if savedSenderMissing}
        <p class="notice notice-warning" role="status">{m.sched_rem_notice_sender_missing()}</p>
      {/if}
      {#if data.hasUntaggedAccounts}
        <p class="notice notice-warning" role="status">{m.sched_rem_notice_untagged()}</p>
      {/if}
      {#if catalog.length === 0}
        <p class="t-caption">{m.sched_rem_no_channels()}</p>
      {:else}
        <div class="flex flex-wrap gap-2">
          {#each catalog as c (chanKey(c))}
            <Button
              variant="ghost"
              size="sm"
              type="button"
              class="chip {chanSelected(c) ? 'chip-on' : ''}"
              disabled={removingSender}
              onclick={() => toggleChannel(c)}
              title={`${c.channel} · ${c.name ?? c.phone ?? c.accountId}`}
            >
              <ChannelBrandIcon channel={c.channel} size={iconSizes.md} />
              <span class="opacity-80">{c.name ?? c.phone ?? c.accountId}</span>
            </Button>
          {/each}
        </div>
      {/if}
    </Card>

    <Card padding="lg">
      <ReminderTestPhones phones={testPhones} onsave={saveTestPhones} />
    </Card>

    <!-- When notifications fire -->
    <Card padding="lg">
      <div class="t-label mb-2">{m.sched_rem_stages()}</div>
      <div class="flex flex-col gap-2">
        {#each stages as s, i (s.key)}
          <div class="stage {s.enabled ? '' : 'stage-off'}">
            <Toggle
              bind:checked={s.enabled}
              onchange={saveStages}
              size="sm"
              ariaLabel={stageLabel(s.key)}
            />
            <div class="stage-main">
              <div id="{uid}-stage-{s.key}" class="font-medium text-sm">{stageLabel(s.key)}</div>
              {#if s.minutesBefore != null}
                <div class="flex items-center gap-1">
                  <NumberInput
                    presentation="bare"
                    labelledBy="{uid}-stage-{s.key} {uid}-before-{s.key}"
                    class="num"
                    min={0}
                    bind:value={s.minutesBefore}
                    onchange={saveStages}
                  />
                  <span id="{uid}-before-{s.key}" class="t-caption"
                    >{m.sched_rem_minutes_before()}</span
                  >
                </div>
              {:else}
                <div class="t-caption">{m.sched_rem_confirmation_note()}</div>
              {/if}
            </div>
            <label class="recip">
              <span class="t-caption">{m.sched_rem_recipient()}</span>
              <Select
                ariaLabel={m.sched_rem_recipient()}
                class="num"
                bind:value={s.recipients}
                onchange={saveStages}
              >
                <option value="client">{m.sched_rem_recipient_client()}</option>
                <option value="team">{m.sched_rem_recipient_team()}</option>
                <option value="both">{m.sched_rem_recipient_both()}</option>
              </Select>
            </label>
            {#if s.key !== 'confirmation'}
              <Button
                variant="ghost"
                size="sm"
                class="icon-btn"
                onclick={() => removeStage(i)}
                title={m.sched_rem_remove()}><Trash2 size={iconSizes.sm} /></Button
              >
            {/if}
          </div>
        {/each}
      </div>
      <Button variant="ghost" size="sm" class="add" onclick={addStage}
        ><Plus size={iconSizes.sm} /> {m.sched_rem_add_stage()}</Button
      >
    </Card>

    <!-- How long the agent waits for a client who said "no" (spec 139). -->
    <Card padding="lg">
      <label class="field max-w-xs">
        <span id="{uid}-wait" class="t-label">{m.sched_rem_wait_label()}</span>
        <span class="flex items-center gap-2">
          <NumberInput
            presentation="bare"
            labelledBy="{uid}-wait"
            class="num"
            inputmode="numeric"
            min={WAIT_MIN}
            max={WAIT_MAX}
            step={1}
            binding="controlled"
            nativeValue={waitText}
            invalid={waitInvalid}
            aria-describedby="sched-rem-wait-help"
            oninput={onWaitInput}
            onblur={onWaitBlur}
          />
          <span class="t-caption">{m.sched_rem_wait_unit()}</span>
        </span>
      </label>
      <p class="t-caption mt-2" id="sched-rem-wait-help" role="status">
        {waitInvalid ? m.sched_rem_wait_range() : m.sched_rem_wait_help()}
      </p>
    </Card>

    {#if aiProactive}
      <!-- Confirmations -->
      <Card padding="lg">
        <div class="t-label">{m.sched_rem_confirm_title()}</div>
        <div class="mt-2 flex items-center justify-between gap-4">
          <div>
            <div class="font-medium text-sm flex items-center gap-1">
              <Sparkles size={iconSizes.sm} class="text-link" />
              {m.sched_rem_infer()}
            </div>
            <div class="t-caption">
              {inferConfirmation.value ? m.sched_rem_infer_on() : m.sched_rem_infer_off()}
            </div>
          </div>
          <Toggle
            checked={inferConfirmation.value}
            pending={inferConfirmation.pending}
            onchange={(v) => (inferConfirmation.value = v)}
            size="sm"
            ariaLabel={m.sched_rem_infer()}
          />
        </div>
      </Card>
    {/if}

    <!-- Message + personalization -->
    <Card padding="lg">
      <label class="field max-w-xs">
        <span class="t-caption">{m.sched_rem_fromName()}</span>
        <input
          class="txt"
          bind:value={fromName.value}
          onblur={fromName.flush}
          placeholder="FACES"
        />
        <span class="t-caption">{m.sched_rem_fromName_help()}</span>
      </label>
      {#if aiProactive}
        <div class="mt-4 flex items-center justify-between gap-4">
          <div>
            <div class="font-medium text-sm flex items-center gap-1">
              <Sparkles size={iconSizes.sm} class="text-link" />
              {m.sched_rem_personalize()}
            </div>
            <div class="t-caption">{m.sched_rem_personalize_desc()}</div>
          </div>
          <Toggle
            checked={personalize.value}
            pending={personalize.pending}
            onchange={(v) => (personalize.value = v)}
            size="sm"
            ariaLabel={m.sched_rem_personalize()}
          />
        </div>
        {#if personalize.value}
          <div class="preview mt-3">
            <div class="flex items-center justify-between mb-1">
              <span class="t-caption">{m.sched_rem_preview()}</span>
              <Button
                variant="ghost"
                size="sm"
                class="icon-btn"
                onclick={regenerate}
                loading={previewLoading}
                title={m.sched_rem_regenerate()}
              >
                <RefreshCw size={iconSizes.sm} />
                {m.sched_rem_regenerate()}
              </Button>
            </div>
            <p class="preview-text">{previewLoading && !previewText ? '…' : previewText || '—'}</p>
          </div>
        {/if}
      {/if}
    </Card>

    <!-- Status + activity -->
    <Card padding="lg">
      <div class="flex items-center gap-4 mb-3">
        <div class="t-label">{m.sched_rem_activity()}</div>
        <span class="t-caption">· {m.sched_rem_stat_window()}</span>
        <div class="flex-1"></div>
        <span class="stat"><Check size={iconSizes.sm} /> {counts.sent}</span>
        <span class="stat"><X size={iconSizes.sm} /> {counts.failed}</span>
        <span class="stat"><MinusCircle size={iconSizes.sm} /> {counts.skipped}</span>
      </div>
      {#if recent.length === 0}
        <EmptyState title={m.sched_rem_empty_activity()} compact />
      {:else}
        <div class="flex flex-col">
          {#each recent as r (r.id)}
            <div class="row">
              <span class="row-stage">{stageLabel(r.stage)}</span>
              <span class="flex-1 truncate">{r.serviceTitle ?? '—'}</span>
              <span class="t-caption truncate">{r.recipient ?? ''}</span>
              <Badge>{r.status}</Badge>
              <span class="t-caption">{fmt(r.createdAt)}</span>
            </div>
          {/each}
        </div>
      {/if}
    </Card>
  </PageBody>
</PageShell>

<style>
  .notice {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
    margin: 0;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--notice-border);
    border-radius: var(--radius-lg);
    background: var(--notice-surface);
    color: var(--notice-fg);
    font-size: var(--font-size-body, 14px);
  }
  .notice-warning {
    --notice-surface: var(--color-warning-surface);
    --notice-border: var(--color-warning-border);
    --notice-fg: var(--color-warning-fg);
  }
  .notice-danger {
    --notice-surface: var(--color-danger-surface);
    --notice-border: var(--color-danger-border);
    --notice-fg: var(--color-danger-fg);
  }
  .notice :global(svg) {
    flex-shrink: 0;
    margin-top: var(--space-0-5);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-field-gap);
  }
  .txt {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    height: var(--control-height-md);
    padding: 0 var(--space-2, 8px);
    background: var(--color-card);
    font-size: var(--font-size-body, 14px);
    width: 100%;
  }
  .stage-main :global(.num),
  .field :global(.num) {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    height: var(--control-height-sm);
    padding: 0 var(--space-2, 8px);
    background: var(--color-card);
    font-size: var(--font-size-body, 14px);
    width: 5.5rem;
  }
  .stage {
    display: flex;
    align-items: center;
    gap: var(--space-3, 12px);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    padding: var(--space-2, 8px) var(--space-3, 12px);
  }
  .stage-off {
    opacity: 0.55;
  }
  .stage-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
  }
  .recip {
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
  }
  .preview {
    border: 1px dashed var(--hairline);
    border-radius: var(--radius-lg);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    background: color-mix(in srgb, var(--color-accent) 6%, transparent);
  }
  .preview-text {
    font-size: var(--font-size-body, 14px);
    line-height: 1.4;
  }
  .stat {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1, 4px);
    font-size: var(--font-size-body, 14px);
    color: var(--color-muted-foreground);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-2, 8px) 0;
    border-bottom: 1px solid var(--hairline);
    font-size: var(--font-size-body, 14px);
  }
  .row:last-child {
    border-bottom: none;
  }
  .row-stage {
    min-width: 150px;
    font-weight: 500;
  }
</style>
