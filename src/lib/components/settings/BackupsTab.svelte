<script lang="ts">
  import { onMount } from 'svelte';
  import { appLocale } from '$lib/utils/format';
  import { invalidate } from '$app/navigation';
  import * as m from '$lib/paraglide/messages';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { hostsState } from '$lib/state/features/hosts.svelte';
  import { iconSizes, Button, Badge, NumberInput } from '$lib/components/ui';
  import type { SemanticValue } from '@minion-stack/ui';
  import { ApiError, fetchJson } from '$lib/api/fetch-json';
  import { jsonMutation, mutationErrorMessage } from '$lib/api/json-mutation';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import { DatabaseBackup, Play, RotateCcw, Trash2, TestTube } from 'lucide-svelte';
  import { createSaveStatus, saveAndRefresh } from '$lib/records/save-status.svelte';
  import { tryUseActions } from '$lib/services/actions/context';
  import SaveIndicator from '$lib/records/SaveIndicator.svelte';

  // Server-loaded initial config (from /settings/backups/+page.server.ts).
  // null = no config row yet; undefined = legacy embedded usage (fall back to fetch).
  interface BackupConfigShape {
    backupHost?: string | null;
    backupUser?: string | null;
    backupPort?: number | null;
    backupBasePath?: string | null;
    schedule?: string | null;
    retentionCount?: number | null;
    enabled?: boolean | null;
  }
  interface Props {
    initialConfig?: BackupConfigShape | null;
  }
  let { initialConfig }: Props = $props();
  const hasServerData = $derived(initialConfig !== undefined);

  // ─── Backup config state ───────────────────────────────────────
  // svelte-ignore state_referenced_locally
  let backupHost = $state(initialConfig?.backupHost ?? '');
  // svelte-ignore state_referenced_locally
  let backupUser = $state(initialConfig?.backupUser ?? 'root');
  const uid = $props.id();
  // svelte-ignore state_referenced_locally
  let backupPort = $state<number | null>(initialConfig?.backupPort ?? 22);
  // svelte-ignore state_referenced_locally
  let backupBasePath = $state(initialConfig?.backupBasePath ?? '/mnt/agent-data/backups');
  // svelte-ignore state_referenced_locally
  let schedule = $state(initialConfig?.schedule ?? '');
  // svelte-ignore state_referenced_locally
  let retentionCount = $state<number | null>(initialConfig?.retentionCount ?? 7);
  // svelte-ignore state_referenced_locally
  let enabled = $state(!!initialConfig?.enabled);
  // autosave (policy O): every field commits on native `change` (blur/Enter/
  // toggle). `/api/backup-config` is a whole-object upsert, so the body is the
  // current local config — the same object the Save button used to send.
  const configStatus = createSaveStatus();
  let testing = $state(false);
  let testResult = $state<{ ok: boolean; message: string } | null>(null);
  let configError = $state<string | null>(null);

  // ─── Snapshots state ──────────────────────────────────────────
  interface Snapshot {
    id: string;
    serverId: string;
    snapshotPath: string;
    // Postgres timestamps arrive as ISO strings over the API.
    timestamp: string;
    sizeBytes: number | null;
    status: string;
    createdAt: string;
  }
  let snapshots = $state<Snapshot[]>([]);
  let loadingSnapshots = $state(false);
  let snapshotError = $state<string | null>(null);

  // ─── Streaming state ──────────────────────────────────────────
  let running = $state(false);
  let runningAction = $state<'backup' | 'restore' | null>(null);
  let logLines = $state<string[]>([]);
  let logContainer: HTMLElement | undefined = $state();

  // ─── Confirm restore dialog ───────────────────────────────────
  let confirmRestore = $state<Snapshot | null>(null);

  // The API answers in English with a code; the person reads it in their own language.
  const BACKUP_ERRORS: Record<string, () => string> = {
    backup_host_missing: m.backup_hostMissing,
    backup_folder_missing: m.backup_folderMissing,
    backup_delete_failed: m.backup_deleteFailed,
  };
  function backupError(body: unknown, fallback: string): string {
    const code = (body as { code?: string } | null | undefined)?.code;
    return BACKUP_ERRORS[code ?? '']?.() ?? fallback;
  }

  // ─── Load backup config ───────────────────────────────────────
  async function loadConfig() {
    configError = null;
    try {
      const data = await fetchJson<{ config?: BackupConfigShape | null }>('/api/backup-config');
      if (data.config) {
        backupHost = data.config.backupHost ?? '';
        backupUser = data.config.backupUser ?? 'root';
        backupPort = data.config.backupPort ?? 22;
        backupBasePath = data.config.backupBasePath ?? '/mnt/agent-data/backups';
        schedule = data.config.schedule ?? '';
        retentionCount = data.config.retentionCount ?? 7;
        enabled = !!data.config.enabled;
      }
    } catch (e) {
      configError = mutationErrorMessage(e, m.backup_requestFailed());
    }
  }

  // ─── Save backup config ───────────────────────────────────────
  const saveActions = tryUseActions();
  function saveConfig() {
    const scope = saveActions?.scopeVersion;
    const current = () => scope === saveActions?.scopeVersion;
    configError = null;
    const payload = JSON.stringify({
      backupHost,
      backupUser,
      backupPort,
      backupBasePath,
      schedule: schedule || null,
      retentionCount,
      enabled: enabled ? 1 : 0,
    });
    void configStatus
      .run(
        () =>
          saveAndRefresh(
            () =>
              jsonMutation({
                input: '/api/backup-config',
                init: {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: payload,
                },
              }),
            () => invalidate('settings:backups'),
            current,
          ),
        { isCurrent: current },
      )
      .catch((e) => {
        if (current()) configError = mutationErrorMessage(e, m.backup_requestFailed());
      });
  }

  // ─── Test connection ──────────────────────────────────────────
  async function testConnection() {
    testing = true;
    testResult = null;
    try {
      testResult = await fetchJson<{ ok: boolean; message: string }>('/api/backup-config/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupHost, backupUser, backupPort, backupBasePath }),
      });
    } catch (error) {
      testResult = { ok: false, message: mutationErrorMessage(error, m.backup_requestFailed()) };
    } finally {
      testing = false;
    }
  }

  // ─── Load snapshots ──────────────────────────────────────────
  async function loadSnapshots() {
    if (!hostsState.activeHostId) return;
    loadingSnapshots = true;
    snapshotError = null;
    try {
      const data = await fetchJson<{ snapshots?: Snapshot[] }>(
        `/api/servers/${hostsState.activeHostId}/backups`,
      );
      snapshots = data.snapshots ?? [];
    } catch (e) {
      snapshotError = mutationErrorMessage(e, m.backup_requestFailed());
    } finally {
      loadingSnapshots = false;
    }
  }

  // ─── Run backup (SSE) ────────────────────────────────────────
  async function startBackup() {
    if (!hostsState.activeHostId || running) return;
    running = true;
    runningAction = 'backup';
    logLines = [];

    try {
      // INTENTIONAL RAW FETCH: successful response is an SSE stream consumed by readSSE.
      const res = await fetch(`/api/servers/${hostsState.activeHostId}/backups/run`, {
        method: 'POST',
      });
      if (!res.ok) {
        const err = await res.json();
        logLines = [`Error: ${backupError(err, err.error)}`];
        running = false;
        runningAction = null;
        return;
      }
      await readSSE(res);
    } catch (e) {
      logLines = [...logLines, `Error: ${e}`];
    } finally {
      running = false;
      runningAction = null;
      loadSnapshots();
    }
  }

  // ─── Run restore (SSE) ───────────────────────────────────────
  async function startRestore(snapshot: Snapshot) {
    if (!hostsState.activeHostId || running) return;
    running = true;
    runningAction = 'restore';
    logLines = [];
    snapshotError = null;
    let complete = false;

    try {
      // INTENTIONAL RAW FETCH: successful response is an SSE stream consumed by readSSE.
      const res = await fetch(`/api/servers/${hostsState.activeHostId}/backups/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshotPath: snapshot.snapshotPath }),
      });
      if (!res.ok) {
        const err = await res.json();
        logLines = [`Error: ${backupError(err, err.error)}`];
        running = false;
        runningAction = null;
        return;
      }
      confirmRestore = null;
      complete = (await readSSE(res)) === 'complete';
    } catch (e) {
      logLines = [...logLines, `Error: ${e}`];
    } finally {
      if (!complete) snapshotError = m.backup_restoreFailed();
      running = false;
      runningAction = null;
    }
  }

  // ─── Delete snapshot ──────────────────────────────────────────
  async function deleteSnapshot(snapshot: Snapshot) {
    if (!hostsState.activeHostId) return;
    snapshotError = null;
    try {
      await jsonMutation({
        input: `/api/servers/${hostsState.activeHostId}/backups/${snapshot.id}`,
        init: { method: 'DELETE' },
        onSuccess: () => {
          snapshots = snapshots.filter((s) => s.id !== snapshot.id);
        },
      });
    } catch (e) {
      snapshotError = backupError(
        e instanceof ApiError ? e.details : null,
        mutationErrorMessage(e, m.backup_requestFailed()),
      );
    }
  }

  // ─── SSE reader ───────────────────────────────────────────────
  /** Returns the status of the final event, or null when the stream ended without one. */
  async function readSSE(res: Response): Promise<string | null> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let status: string | null = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (line.startsWith('data: ')) {
            try {
              const data = JSON.parse(line.slice(6));
              if (data.status) status = data.status;
              if (data.line) {
                logLines = [...logLines, data.line];
                requestAnimationFrame(() => {
                  if (logContainer) logContainer.scrollTop = logContainer.scrollHeight;
                });
              }
            } catch {
              /* ignore parse errors */
            }
          }
        }
      }
    }
    return status;
  }

  // ─── Format helpers ───────────────────────────────────────────
  function formatBytes(bytes: number | null): string {
    if (bytes == null) return '-';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatDate(ts: string | number): string {
    return new Date(ts).toLocaleString(appLocale());
  }

  const SNAPSHOT_STATUS_VALUE: Record<string, SemanticValue> = {
    complete: 'success',
    failed: 'error',
  };
  const snapshotColumns: DataColumn<Snapshot>[] = [
    { key: 'timestamp', label: m.backup_colDate(), custom: true },
    { key: 'sizeBytes', label: m.backup_colSize(), custom: true },
    { key: 'status', label: m.backup_colStatus(), custom: true },
  ];

  // ─── Lifecycle ────────────────────────────────────────────────
  onMount(() => {
    if (!hasServerData) loadConfig();
  });

  $effect(() => {
    if (hostsState.activeHostId) loadSnapshots();
  });
</script>

<div class="space-y-4">
  <!-- Backup Destination Config -->
  <div class="surface-2 rounded-lg px-5 py-4">
    <h2
      class="text-xs font-semibold text-foreground uppercase tracking-wider mb-4 flex items-center gap-2"
    >
      <DatabaseBackup size={iconSizes.sm} class="text-muted-strong" />
      {m.backup_destination()}
      <SaveIndicator
        status={configStatus.status}
        message={configStatus.message}
        onRetry={configStatus.retry}
      />
    </h2>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <label class="block">
        <span class="text-xs text-muted-foreground">{m.backup_host()}</span>
        <input
          type="text"
          bind:value={backupHost}
          onchange={saveConfig}
          placeholder="backup.example.com"
          class="mt-1 w-full bg-bg3 border border-border rounded-[var(--radius-sm)] text-foreground py-[var(--space-1)] px-[var(--space-2)] text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </label>
      <label class="block">
        <span class="text-xs text-muted-foreground">{m.backup_user()}</span>
        <input
          type="text"
          bind:value={backupUser}
          onchange={saveConfig}
          class="mt-1 w-full bg-bg3 border border-border rounded-[var(--radius-sm)] text-foreground py-[var(--space-1)] px-[var(--space-2)] text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </label>
      <label class="block">
        <span id="{uid}-port" class="text-xs text-muted-foreground">{m.backup_port()}</span>
        <NumberInput
          presentation="bare"
          labelledBy="{uid}-port"
          bind:value={backupPort}
          onchange={saveConfig}
          class="mt-1 w-full bg-bg3 border border-border rounded-[var(--radius-sm)] text-foreground py-[var(--space-1)] px-[var(--space-2)] text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </label>
      <label class="block">
        <span class="text-xs text-muted-foreground">{m.backup_basePath()}</span>
        <input
          type="text"
          bind:value={backupBasePath}
          onchange={saveConfig}
          class="mt-1 w-full bg-bg3 border border-border rounded-[var(--radius-sm)] text-foreground py-[var(--space-1)] px-[var(--space-2)] text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </label>
    </div>

    <!-- Schedule & Retention -->
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
      <label class="block">
        <span class="text-xs text-muted-foreground">{m.backup_schedule()}</span>
        <input
          type="text"
          bind:value={schedule}
          onchange={saveConfig}
          placeholder="0 3 * * *"
          class="mt-1 w-full bg-bg3 border border-border rounded-[var(--radius-sm)] text-foreground py-[var(--space-1)] px-[var(--space-2)] text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </label>
      <label class="block">
        <span id="{uid}-keep" class="text-xs text-muted-foreground">{m.backup_keepLast()}</span>
        <NumberInput
          presentation="bare"
          labelledBy="{uid}-keep"
          bind:value={retentionCount}
          onchange={saveConfig}
          min={1}
          class="mt-1 w-full bg-bg3 border border-border rounded-[var(--radius-sm)] text-foreground py-[var(--space-1)] px-[var(--space-2)] text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </label>
      <label class="flex items-center gap-2 self-end pb-1">
        <input type="checkbox" bind:checked={enabled} onchange={saveConfig} class="accent-accent" />
        <span class="text-xs text-muted-foreground">{m.backup_enableScheduled()}</span>
      </label>
    </div>

    <!-- Actions -->
    <div class="flex items-center gap-2 mt-4">
      <Button
        variant="secondary"
        size="sm"
        loading={testing}
        disabled={!backupHost}
        onclick={testConnection}
      >
        {#snippet icon()}<TestTube size={iconSizes.xs} />{/snippet}
        {testing ? m.backup_testing() : m.backup_testConnection()}
      </Button>
      {#if testResult}
        <span class="text-xs {testResult.ok ? 'text-success' : 'text-destructive'}">
          {testResult.message}
        </span>
      {/if}
    </div>
    {#if configError}
      <p class="mt-3 text-xs text-destructive" role="alert">{configError}</p>
    {/if}
  </div>

  <!-- Per-Server Backups -->
  {#if !conn.connected}
    <div class="surface-2 rounded-lg px-5 py-8 text-center">
      <p class="text-sm text-muted-foreground">{m.backup_connectToManage()}</p>
    </div>
  {:else}
    <div class="surface-2 rounded-lg px-5 py-4">
      <div class="flex items-center justify-between mb-4">
        <h2
          class="text-xs font-semibold text-foreground uppercase tracking-wider flex items-center gap-2"
        >
          {m.backup_snapshots()}
        </h2>
        <Button
          variant="primary"
          size="sm"
          loading={running && runningAction === 'backup'}
          disabled={running || !backupHost}
          onclick={startBackup}
        >
          {#snippet icon()}<Play size={iconSizes.xs} />{/snippet}
          {running && runningAction === 'backup' ? m.backup_backingUp() : m.backup_backupNow()}
        </Button>
      </div>

      {#if snapshotError}
        <p class="mb-3 text-xs text-destructive" role="alert">{snapshotError}</p>
      {/if}

      <!-- Snapshot table -->
      {#if snapshots.length > 0}
        <div class="overflow-x-auto">
          {#snippet timestampCell(snapshot: Snapshot)}
            <span class="text-foreground">{formatDate(snapshot.timestamp)}</span>
          {/snippet}
          {#snippet sizeBytesCell(snapshot: Snapshot)}
            <span class="text-muted-foreground">{formatBytes(snapshot.sizeBytes)}</span>
          {/snippet}
          {#snippet statusCell(snapshot: Snapshot)}
            <Badge
              variant="semantic"
              value={SNAPSHOT_STATUS_VALUE[snapshot.status] ?? 'warning'}
              size="sm"
            >
              {snapshot.status}
            </Badge>
          {/snippet}
          {#snippet snapshotRowActions(snapshot: Snapshot)}
            <div class="flex items-center justify-end gap-1">
              {#if snapshot.status === 'complete'}
                <Button
                  variant="ghost"
                  size="icon"
                  title={m.backup_restore()}
                  aria-label={m.backup_restore()}
                  onclick={() => (confirmRestore = snapshot)}
                  disabled={running}
                >
                  {#snippet icon()}<RotateCcw size={iconSizes.sm} />{/snippet}
                </Button>
              {/if}
              <Button
                variant="ghost"
                size="icon"
                class="hover:text-destructive"
                title={m.common_delete()}
                aria-label={m.common_delete()}
                onclick={() => deleteSnapshot(snapshot)}
                disabled={running}
              >
                {#snippet icon()}<Trash2 size={iconSizes.sm} />{/snippet}
              </Button>
            </div>
          {/snippet}
          <DataTable
            ariaLabel={m.backup_snapshots()}
            variant="plain"
            data={snapshots}
            columns={snapshotColumns}
            getRowId={(s) => s.id}
            class="text-xs"
            cells={{ timestamp: timestampCell, sizeBytes: sizeBytesCell, status: statusCell }}
            rowActions={snapshotRowActions}
            rowContextMenu={(snapshot) => [
              {
                id: 'restore',
                label: m.backup_restore(),
                icon: RotateCcw,
                disabled: running || snapshot.status !== 'complete',
                run: () => {
                  confirmRestore = snapshot;
                },
              },
              {
                id: 'delete',
                label: m.common_delete(),
                icon: Trash2,
                danger: true,
                disabled: running,
                run: () => deleteSnapshot(snapshot),
              },
            ]}
            rowActionsMode="always"
          />
        </div>
      {:else if !loadingSnapshots}
        <p class="text-xs text-muted-foreground text-center py-4">{m.backup_noSnapshots()}</p>
      {/if}
    </div>

    <!-- Streaming log output -->
    {#if logLines.length > 0}
      <div class="surface-2 rounded-lg px-5 py-4">
        <h2 class="text-xs font-semibold text-foreground uppercase tracking-wider mb-2">
          {runningAction === 'restore' ? m.backup_restore() : m.backup_backupNow()}
          {m.backup_log()}
        </h2>
        <div
          bind:this={logContainer}
          class="bg-bg font-mono text-[length:var(--font-size-label)] text-muted-foreground p-3 rounded border border-border max-h-64 overflow-y-auto"
        >
          {#each logLines as line, i (i)}
            <div class="whitespace-pre-wrap">{line}</div>
          {/each}
        </div>
      </div>
    {/if}

    <!-- Confirm restore dialog -->
    {#if confirmRestore}
      <div
        class="fixed inset-0 bg-[var(--color-overlay)] flex items-center justify-center z-[var(--layer-modal)]"
      >
        <div class="surface-2 rounded-lg p-6 max-w-sm mx-4">
          <h3 class="text-sm font-semibold text-foreground mb-2">
            {m.backup_confirmRestoreTitle()}
          </h3>
          <p class="text-xs text-muted-foreground mb-4">
            {m.backup_confirmRestoreBody({ date: formatDate(confirmRestore.timestamp) })}
          </p>
          <div class="flex justify-end gap-2">
            <Button variant="secondary" size="sm" onclick={() => (confirmRestore = null)}>
              {m.common_cancel()}
            </Button>
            <Button variant="danger" size="sm" onclick={() => startRestore(confirmRestore!)}>
              {m.backup_restore()}
            </Button>
          </div>
        </div>
      </div>
    {/if}
  {/if}
</div>
