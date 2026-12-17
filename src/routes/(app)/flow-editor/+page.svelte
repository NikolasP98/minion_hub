<script lang="ts">
  import { appLocale } from '$lib/utils/format';
  import { recordPathSegment } from '$lib/utils/record-path';
  import { goto } from '$lib/navigation';
  import { canAct } from '$lib/access/can.svelte';
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { Plus, Workflow } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';
  import FlowGroupSection from '$lib/components/flow-editor/FlowGroupSection.svelte';
  import MasterFlowsSection from '$lib/components/flow-editor/MasterFlowsSection.svelte';
  import { sendRequest } from '$lib/services/gateway.svelte';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { sortGroups, type FlowGroupMeta } from '$lib/flows/groups';
  import { SvelteMap } from 'svelte/reactivity';
  import { iconSizes, Badge, Button, PageHeader } from '$lib/components/ui';
  import AsyncBoundary from '$lib/components/ui/foundations/AsyncBoundary.svelte';
  import PageBody from '$lib/components/ui/foundations/PageBody.svelte';
  import PageShell from '$lib/components/ui/foundations/PageShell.svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import { FLOW_ORG_HEADER } from '$lib/flows/editor-scope';

  type FlowMeta = {
    id: string;
    name: string;
    nodeCount: number;
    createdAt: number;
    updatedAt: number;
    pluginId?: string | null;
    groupId?: string | null;
  };
  type Template = { id: string; name: string; nodes: unknown[]; edges: unknown[] };
  type FlowPluginGroup = {
    pluginId: string;
    displayName: string;
    enabled: boolean;
    templates: Template[];
  };

  let flows = $state<FlowMeta[]>([]);
  let groups = $state<FlowGroupMeta[]>([]);
  let pluginTemplates = $state<Record<string, Template[]>>({});
  let loading = $state(true);
  let createError = $state<string | null>(null);
  const canCreate = $derived(canAct('flows', 'create'));
  const canEdit = $derived(canAct('flows', 'edit'));
  const canDelete = $derived(canAct('flows', 'delete'));
  let loadError = $state<string | null>(null);

  onMount(async () => {
    await loadAll();
    await reconcile();
  });

  // Refresh the flow list when the active org changes (org switcher). Flows are
  // org-scoped, so a switch must re-fetch — invalidateAll() re-runs load fns but
  // this page loads client-side, so it'd otherwise show the previous org's list.
  // Seeded from the initial active org so the first effect run is a no-op (onMount
  // owns the initial load); subsequent changes trigger a reload.
  let activeOrgId = $state((page.data as { activeOrgId?: string | null }).activeOrgId ?? null);
  $effect(() => {
    const org = (page.data as { activeOrgId?: string | null }).activeOrgId ?? null;
    if (org !== activeOrgId) {
      activeOrgId = org;
      loadAll();
      reconcile();
    }
  });

  // A reconcile that failed (an org switch closes the socket it was sent on) runs again on the next connect.
  let reconcileOnConnect = false;
  $effect(() => {
    if (conn.connected && reconcileOnConnect) {
      reconcileOnConnect = false;
      reconcile();
    }
  });

  const currentOrgId = () => (page.data as { activeOrgId?: string | null }).activeOrgId ?? null;

  async function loadAll() {
    // A list that arrives after an org switch belongs to the previous org: drop it.
    const orgId = currentOrgId();
    loading = true;
    loadError = null;
    try {
      const [flowResult, groupResult] = await Promise.all([
        fetchJson<{ flows: FlowMeta[] }>('/api/flows'),
        fetchJson<{ groups: FlowGroupMeta[] }>('/api/flow-groups'),
      ]);
      if (currentOrgId() !== orgId) return;
      flows = flowResult.flows;
      groups = groupResult.groups;
    } catch (error) {
      if (currentOrgId() === orgId) {
        loadError = error instanceof Error ? error.message : m.common_error();
      }
    } finally {
      if (currentOrgId() === orgId) loading = false;
    }
  }

  async function reconcile() {
    if (!canAct('flows', 'create') && !canAct('flows', 'edit')) return;
    // The template list belongs to the org that asked for it, not the one that is current on arrival.
    const orgId = currentOrgId();
    try {
      const res = (await sendRequest('flows.templates.list', {})) as {
        plugins?: FlowPluginGroup[];
        templates?: {
          pluginId: string;
          id: string;
          name: string;
          nodes: unknown[];
          edges: unknown[];
        }[];
      } | null;
      if (currentOrgId() !== orgId) return;
      let plugins: FlowPluginGroup[] = res?.plugins ?? [];
      if (plugins.length === 0 && res?.templates?.length) {
        const byPlugin = new SvelteMap<string, Template[]>();
        for (const t of res.templates) {
          const arr = byPlugin.get(t.pluginId) ?? [];
          arr.push({ id: t.id, name: t.name, nodes: t.nodes, edges: t.edges });
          byPlugin.set(t.pluginId, arr);
        }
        plugins = [...byPlugin].map(([pluginId, templates]) => ({
          pluginId,
          displayName: pluginId,
          enabled: true,
          templates,
        }));
      }
      pluginTemplates = Object.fromEntries(plugins.map((p) => [p.pluginId, p.templates]));
      if (!canAct('flows', 'edit')) return;
      const out = await fetchJson<{
        groupsCreated?: number;
        flowsSeeded?: number;
        flowsReassigned?: number;
        groupsReleased?: number;
        groupsUpdated?: number;
      }>('/api/flows/reconcile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(orgId ? { [FLOW_ORG_HEADER]: orgId } : {}),
        },
        body: JSON.stringify({ plugins }),
      });
      if (
        out.groupsCreated ||
        out.flowsSeeded ||
        out.flowsReassigned ||
        out.groupsReleased ||
        out.groupsUpdated
      ) {
        await loadAll();
      }
    } catch {
      reconcileOnConnect = true;
    }
  }

  const ungrouped = $derived(flows.filter((f) => !f.groupId));
  const orderedGroups = $derived(sortGroups(groups));
  function flowsIn(groupId: string) {
    return flows.filter((f) => f.groupId === groupId);
  }

  async function handleCreate(groupId: string | null) {
    if (!canAct('flows', 'create')) return;
    createError = null;
    try {
      const name = `Flow ${new Date().toLocaleDateString(appLocale())}`;
      const result = await fetchJson<{ id: string }>('/api/flows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, groupId }),
      });
      goto(`/flow-editor/${recordPathSegment(result.id)}`);
    } catch (e) {
      createError = e instanceof Error ? e.message : m.common_error();
    }
  }

  async function handleDeleteFlow(flow: { id: string }) {
    if (!canAct('flows', 'delete')) return;
    createError = null;
    try {
      await fetchJson(`/api/flows/${recordPathSegment(flow.id)}`, { method: 'DELETE' });
      flows = flows.filter((candidate) => candidate.id !== flow.id);
    } catch (error) {
      createError = error instanceof Error ? error.message : m.common_error();
    }
  }

  async function handleNewGroup() {
    if (!canAct('flows', 'create')) return;
    const name = prompt(m.flow_groupNamePrompt());
    if (!name) return;
    createError = null;
    try {
      await fetchJson('/api/flow-groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      await loadAll();
    } catch (error) {
      createError = error instanceof Error ? error.message : m.common_error();
    }
  }

  async function handleRenameGroup(group: FlowGroupMeta) {
    if (!canAct('flows', 'edit')) return;
    const name = prompt(m.flow_groupNamePrompt(), group.name);
    if (!name) return;
    createError = null;
    try {
      await fetchJson(`/api/flow-groups/${group.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      await loadAll();
    } catch (error) {
      createError = error instanceof Error ? error.message : m.common_error();
    }
  }

  async function handleDeleteGroup(group: FlowGroupMeta) {
    if (!canAct('flows', 'delete')) return;
    createError = null;
    try {
      await fetchJson(`/api/flow-groups/${group.id}`, { method: 'DELETE' });
      await loadAll();
    } catch (error) {
      createError = error instanceof Error ? error.message : m.common_error();
    }
  }
</script>

<PageShell archetype="collection" scroll="none">
  <PageHeader title={m.flow_title()} subtitle={m.flow_canvasLabel()}>
    {#snippet leading()}<Workflow size={iconSizes.md} aria-hidden="true" />{/snippet}
    {#snippet primaryActions()}
      {#if canCreate}
        <Button variant="primary" size="sm" onclick={() => handleCreate(null)}>
          {#snippet icon()}<Plus size={iconSizes.sm} aria-hidden="true" />{/snippet}
          {m.flow_newFlow()}
        </Button>
      {/if}
    {/snippet}
    {#snippet secondaryActions()}
      {#if canCreate}
        <Button variant="secondary" size="sm" onclick={handleNewGroup}>
          {#snippet icon()}<Plus size={iconSizes.sm} aria-hidden="true" />{/snippet}
          {m.flow_newGroup()}
        </Button>
      {:else if !canEdit && !canDelete}
        <Badge variant="neutral" size="sm">{m.flow_readOnly()}</Badge>
      {/if}
    {/snippet}
  </PageHeader>

  <PageBody width="content" scroll="region">
    {#if createError}
      <p class="operation-error" role="alert">{createError}</p>
    {/if}

    <MasterFlowsSection />

    <AsyncBoundary
      state={loading
        ? { kind: 'loading' }
        : loadError
          ? { kind: 'error', title: m.common_error(), description: loadError, retry: loadAll }
          : flows.length === 0 && groups.length === 0
            ? {
                kind: 'empty',
                title: m.flow_noFlows(),
                description: canCreate ? m.flow_createFirst() : undefined,
              }
            : { kind: 'ready' }}
    >
      {#snippet emptyAction()}
        {#if canCreate}
          <Button variant="primary" size="sm" onclick={() => handleCreate(null)}
            >{m.flow_newFlow()}</Button
          >
        {/if}
      {/snippet}
      <FlowGroupSection
        title={m.flow_myFlows()}
        kind="my"
        flows={ungrouped}
        onNewBlank={canCreate ? () => handleCreate(null) : undefined}
        onDeleteFlow={canDelete ? handleDeleteFlow : undefined}
      />
      {#each orderedGroups as group (group.id)}
        <FlowGroupSection
          title={group.name}
          kind={group.pluginId ? 'plugin' : 'user'}
          pluginId={group.pluginId}
          groupId={group.id}
          disabled={group.disabled}
          flows={flowsIn(group.id)}
          templates={group.pluginId ? (pluginTemplates[group.pluginId] ?? []) : []}
          onNewBlank={canCreate && !group.pluginId ? () => handleCreate(group.id) : undefined}
          onDeleteFlow={canDelete ? handleDeleteFlow : undefined}
          onRenameGroup={canEdit ? () => handleRenameGroup(group) : undefined}
          onDeleteGroup={canDelete ? () => handleDeleteGroup(group) : undefined}
          canCreateFromTemplate={canCreate}
          onChanged={loadAll}
        />
      {/each}
    </AsyncBoundary>
  </PageBody>
</PageShell>

<style>
  .operation-error {
    margin-bottom: var(--space-4);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-danger-border);
    border-radius: var(--radius-md);
    color: var(--color-danger-fg);
    background: var(--color-danger-surface);
    font-family: var(--font-family-mono);
    font-size: var(--font-size-mono);
    line-height: var(--line-height-compact);
  }
</style>
