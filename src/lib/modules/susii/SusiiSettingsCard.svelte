<script lang="ts">
  import { Plug } from 'lucide-svelte';
  import { Button, Card, Input, ProgressBar, iconSizes } from '$lib/components/ui';
  import { ApiError, fetchJson } from '$lib/api/fetch-json';
  import type { FinanceSettingsContribution } from '$lib/modules/finances/settings';
  import * as m from '$lib/paraglide/messages';
  import { tryUseActions } from '$lib/services/actions/context';
  import { financeSync } from '$lib/state/features/finance-sync.svelte';
  import { formatDate } from '$lib/utils/format';

  let {
    connection,
    canEdit,
    onUnavailable,
  }: {
    connection: FinanceSettingsContribution['connection'];
    canEdit: boolean;
    onUnavailable: () => void;
  } = $props();

  const actions = tryUseActions();
  const uid = $props.id();
  // svelte-ignore state_referenced_locally
  let businessId = $state(connection?.businessId?.toString() ?? '');
  // svelte-ignore state_referenced_locally
  let savedBusinessId = $state(connection?.businessId ?? null);
  let username = $state('');
  let password = $state('');
  // svelte-ignore state_referenced_locally
  let connected = $state(connection?.enabled && connection.hasCredentials);
  // svelte-ignore state_referenced_locally
  let hasCredentials = $state(connection?.hasCredentials ?? false);
  // svelte-ignore state_referenced_locally
  let probeStatus = $state(connection?.lastProbeStatus ?? null);
  let pending = $state<'save' | 'probe' | null>(null);
  let feedback = $state<{ ok: boolean; text: string } | null>(null);
  let hidden = $state(false);
  const displayStatus = $derived(statusLabel(financeSync.status));
  const lastSync = $derived(financeSync.finishedAt ?? connection?.lastSyncAt);
  const positiveBusinessId = $derived(
    Number.isSafeInteger(Number(businessId)) && Number(businessId) > 0,
  );

  const savedConnection = $derived(connected && Number(businessId) === savedBusinessId);

  const completeLogin = $derived(!!username.trim() && !!password.trim());
  const reuseLogin = $derived(hasCredentials && !username.trim() && !password.trim());

  function statusLabel(status: string | null) {
    switch (status) {
      case 'queued':
      case 'running':
        return m.fin_sync_status_running();
      case 'succeeded':
        return m.fin_sync_status_succeeded();
      case 'failed':
        return m.fin_sync_status_failed();
      case 'cancelled':
        return m.fin_sync_status_cancelled();
      default:
        return '';
    }
  }

  function unavailable(error: unknown) {
    if (error instanceof ApiError && error.status === 404) {
      hidden = true;
      onUnavailable();
      return true;
    }
    return false;
  }

  async function save() {
    pending = 'save';
    feedback = null;
    try {
      await fetchJson('/api/finances/sources', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'susii',
          config: { businessId: Number(businessId) },
          username,
          password,
        }),
      });
      username = '';
      password = '';
      connected = true;
      hasCredentials = true;
      savedBusinessId = Number(businessId);
      probeStatus = null;
      feedback = { ok: true, text: m.fin_connector_saved() };
    } catch (error) {
      if (!unavailable(error)) feedback = { ok: false, text: m.fin_connector_error() };
    } finally {
      pending = null;
    }
  }

  async function probe() {
    pending = 'probe';
    feedback = null;
    try {
      const result = await fetchJson<{ status: string }>('/api/finances/sources/probe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'susii' }),
      });
      probeStatus = result.status;
    } catch (error) {
      if (!unavailable(error)) probeStatus = 'unavailable';
    } finally {
      pending = null;
    }
  }
</script>

{#if !hidden && !financeSync.unavailable}
  <section data-testid="susii-finance-settings" aria-labelledby="{uid}-title">
    <Card padding="md">
      {#snippet header()}
        <h2
          id="{uid}-title"
          class="t-caption flex items-center gap-2 font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]"
        >
          <Plug size={iconSizes.sm} aria-hidden="true" />
          {m.fin_susii_title()}
        </h2>
      {/snippet}

      <div class="grid gap-4 min-w-0">
        {#if canEdit}
          <Input
            label={m.fin_connector_business_id()}
            type="number"
            min="1"
            step="1"
            bind:value={businessId}
          />
          <div class="grid gap-3 sm:grid-cols-2">
            <Input
              label={m.fin_connector_secret_username()}
              autocomplete="username"
              bind:value={username}
            />
            <Input
              label={m.fin_connector_secret_password()}
              type="password"
              autocomplete="new-password"
              bind:value={password}
            />
          </div>
          {#if hasCredentials}
            <p class="t-caption">{m.fin_connector_credentials_hint()}</p>
          {/if}
          <div class="flex flex-wrap gap-2">
            <Button
              variant="primary"
              size="sm"
              onclick={save}
              loading={pending === 'save'}
              disabled={pending !== null || !positiveBusinessId || (!completeLogin && !reuseLogin)}
            >
              {m.fin_connector_save()}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onclick={probe}
              loading={pending === 'probe'}
              disabled={pending !== null || !savedConnection}
            >
              {m.fin_susii_test()}
            </Button>
          </div>
        {/if}
        {#if feedback}
          <p
            role="status"
            class={feedback.ok ? 't-caption' : 't-caption text-[var(--color-danger-fg)]'}
          >
            {feedback.text}
          </p>
        {/if}
        {#if probeStatus}
          <p role="status" class="t-caption">
            {probeStatus === 'valid'
              ? m.fin_susii_verified()
              : probeStatus === 'invalid'
                ? m.fin_susii_refused()
                : m.fin_susii_unavailable()}
          </p>
        {/if}

        <div class="grid gap-2 border-t border-[var(--color-border-default)] pt-3">
          {#if lastSync}
            <p class="t-caption">
              {m.fin_connector_last_sync()}
              {formatDate(lastSync, {
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                second: 'numeric',
              })}
            </p>
          {/if}
          {#if financeSync.active || displayStatus}
            <ProgressBar
              value={financeSync.active && financeSync.total === null
                ? null
                : financeSync.processed}
              max={financeSync.total || Math.max(financeSync.processed, 1)}
              label={displayStatus}
              detail={financeSync.total === null
                ? String(financeSync.processed)
                : m.fin_sync_progress({
                    processed: financeSync.processed,
                    total: financeSync.total,
                  })}
            />
          {:else if financeSync.statusReadSuccessfully && financeSync.status === null && !lastSync}
            <p class="t-caption">{m.fin_susii_no_import()}</p>
          {/if}
          {#if financeSync.status === 'failed'}
            <p role="status" class="t-caption text-[var(--color-danger-fg)]">
              {m.fin_susii_import_failed()}
            </p>
          {:else if financeSync.error}
            <p role="status" class="t-caption text-[var(--color-danger-fg)]">{financeSync.error}</p>
          {/if}
          {#if canEdit}
            <div class="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onclick={() => financeSync.start('susii', actions)}
                disabled={!savedConnection || financeSync.active || financeSync.outcomeUnknown}
              >
                {m.fin_susii_import_now()}
              </Button>
              {#if financeSync.outcomeUnknown}
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={() => financeSync.refresh('susii', actions)}
                >
                  {m.fin_sync_check_status()}
                </Button>
              {/if}
              {#if financeSync.active}
                <Button variant="ghost" size="sm" onclick={() => financeSync.cancel('susii')}>
                  {m.fin_susii_stop()}
                </Button>
              {/if}
            </div>
          {/if}
        </div>
      </div>
    </Card>
  </section>
{/if}
