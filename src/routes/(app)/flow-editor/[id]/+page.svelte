<script lang="ts">
  import { recordPathSegment } from '$lib/utils/record-path';
  import { page } from '$app/state';
  import { untrack } from 'svelte';
  import { createBackNav } from '$lib/nav/back-nav.svelte';
  import FlowCanvas from '$lib/components/flow-editor/FlowCanvas.svelte';
  import FlowSidebar from '$lib/components/flow-editor/FlowSidebar.svelte';
  import FlowCopilotPanel from '$lib/components/flow-editor/FlowCopilotPanel.svelte';
  import { hasFeature } from '$lib/access/premium';
  import {
    flowEditorState,
    canEditFlow,
    beginFlowProposalApply,
    clearFlowProposalPreview,
    commitFlowProposal,
    previewFlowProposal,
    captureFlowScope,
    captureFlowWriteAcknowledgement,
    downloadFlowDrafts,
    flowDraftRecoveryAvailable,
    flowScopeHeaders,
    isFlowScopeCurrent,
    isFlowScopeVisible,
    markDirty,
    loadFlow,
    deleteNode,
    duplicateNode,
    openNodeConfig,
    nodeHasConfig,
    triggerChannelFilter,
    setNodes,
    setEdges,
  } from '$lib/state/features/flow-editor.svelte';
  import { ApiError } from '$lib/api/fetch-json';
  import {
    FLOW_ACTOR_HEADER,
    FLOW_VERSION_CONFLICT,
    type FlowProposal,
  } from '$lib/flows/editor-scope';
  import { diffFlow } from '$lib/flows/flow-diff';
  import { coordinateFlowActivation } from '$lib/flows/flow-activation';
  import type { WorkingFlow } from '$lib/flows/flow-ops';
  import { jsonMutation, mutationErrorMessage } from '$lib/api/json-mutation';
  import { isAdmin } from '$lib/state/features/user.svelte';
  import type { TriggerNodeData, ScheduleNodeData } from '$lib/state/features/flow-editor.svelte';
  import ConsolePanel from '$lib/components/flow-editor/ConsolePanel.svelte';
  import { captureGatewayRequests } from '$lib/services/gateway-rpc';
  import { ArrowLeft, Copy, PanelLeft, Sparkles, Trash2 } from 'lucide-svelte';
  import { iconSizes, Badge, Button, Input, PageHeader } from '$lib/components/ui';
  import AsyncBoundary from '$lib/components/ui/foundations/AsyncBoundary.svelte';
  import Layer from '$lib/components/ui/foundations/Layer.svelte';
  import PageBody from '$lib/components/ui/foundations/PageBody.svelte';
  import PageShell from '$lib/components/ui/foundations/PageShell.svelte';
  import * as m from '$lib/paraglide/messages';

  import { floatingLayer } from '$lib/components/ui/floating-layer.svelte';
  const back = createBackNav('/flow-editor', m.flow_backToFlows);
  const flowId = $derived(page.params.id);
  const canEdit = $derived(canEditFlow());
  let flowLoading = $state(true);
  let loadError = $state<string | null>(null);
  let operationError = $state<string | null>(null);
  type EditorScope = NonNullable<ReturnType<typeof captureFlowScope>>;
  let activation = $state.raw<EditorScope | null>(null);
  const isActivating = $derived(!!activation && isFlowScopeVisible(activation));
  let paletteOpen = $state(false);
  let copilotOpen = $state(false);
  const hasTrigger = $derived(
    flowEditorState.nodes.some(
      (n) => n.type === 'trigger' || n.type === 'pluginTrigger' || n.type === 'schedule',
    ),
  );

  async function handleActivate() {
    const scope = captureFlowScope();
    if (!canEditFlow() || activation || !scope) return;
    const requestGateway = captureGatewayRequests([
      'flows.schedule.register',
      'flows.schedule.unregister',
      'flows.trigger.register',
      'flows.trigger.unregister',
    ]);
    activation = scope;
    operationError = null;
    try {
      const previousActive = flowEditorState.flowActive;
      const newActive = !flowEditorState.flowActive;
      const scheduleNode = flowEditorState.nodes.find((n) => n.type === 'schedule');
      const triggerNode = flowEditorState.nodes.find(
        (n) => n.type === 'trigger' || n.type === 'pluginTrigger',
      );

      await coordinateFlowActivation({
        previousActive,
        nextActive: newActive,
        syncGateway: async (active) => {
          // A schedule-entry flow registers with the gateway's interval
          // scheduler instead of the event-driven trigger-manager.
          if (scheduleNode) {
            const sd = scheduleNode.data as ScheduleNodeData;
            if (active) {
              await requestGateway('flows.schedule.register', {
                flowId: scope.flowId,
                every: sd.every,
                unit: sd.unit,
                atTime: sd.atTime,
              });
            } else {
              await requestGateway('flows.schedule.unregister', { flowId: scope.flowId });
            }
            return;
          }

          if (!triggerNode) return;
          const td = triggerNode.data as TriggerNodeData;
          if (active) {
            await requestGateway('flows.trigger.register', {
              flowId: scope.flowId,
              event: td.event,
              deliverResponse: td.deliverResponse,
              ...triggerChannelFilter(td),
              filterAgentId: td.filterAgentId,
            });
          } else {
            await requestGateway('flows.trigger.unregister', { flowId: scope.flowId });
          }
        },
        persist: async (active) => {
          if (!isFlowScopeCurrent(scope) || !canEditFlow()) throw new Error(m.common_error());
          const acknowledge = captureFlowWriteAcknowledgement(scope);
          await jsonMutation({
            input: `/api/flows/${recordPathSegment(scope.flowId)}`,
            init: {
              method: 'PUT',
              headers: flowScopeHeaders(scope),
              body: JSON.stringify({ active }),
            },
            onSuccess: acknowledge,
          });
        },
      });
      // Local UI commits only after both systems agree.
      if (isFlowScopeVisible(scope)) flowEditorState.flowActive = newActive;
    } catch (error) {
      if (isFlowScopeVisible(scope)) operationError = mutationErrorMessage(error, m.common_error());
    } finally {
      activation = null;
    }
  }

  async function hydrateFlow(id: string, signal: AbortSignal) {
    flowLoading = true;
    loadError = null;
    try {
      await loadFlow(id, signal);
    } catch (e) {
      if (!signal.aborted) loadError = e instanceof Error ? e.message : m.common_error();
    } finally {
      if (!signal.aborted) flowLoading = false;
    }
  }

  let retryLoad = $state(0);
  $effect(() => {
    const id = flowId;
    // Refetch the saved graph on a route, org or permission change.
    void page.data.activeOrgId;
    void page.data.user?.id;
    void canEdit;
    void retryLoad;
    if (!id) return;
    const abort = new AbortController();
    untrack(() => {
      backup = null;
      operationError = null;
      paletteOpen = false;
      copilotOpen = false;
      void hydrateFlow(id, abort.signal);
    });
    return () => abort.abort();
  });

  function handleNameInput(e: Event) {
    if (!canEditFlow()) return;
    flowEditorState.flowName = (e.target as HTMLInputElement).value;
    markDirty();
  }

  // ── Flow copilot (admin or flow owner) ──────────────────────────────────────
  const currentUserId = $derived((page.data as { user?: { id?: string } }).user?.id ?? null);
  // Spec 043: the copilot is a model call; not rendered for an org without `ai`.
  const canCopilot = $derived(
    canEdit &&
      hasFeature('ai') &&
      (isAdmin.value ||
        (!!flowEditorState.flowOwnerId && flowEditorState.flowOwnerId === currentUserId)),
  );

  let backup: WorkingFlow | null = null;

  function copilotHeaders(scope: EditorScope) {
    return { ...flowScopeHeaders(scope), [FLOW_ACTOR_HEADER]: scope.actorId ?? '' };
  }

  function isCopilotVisible(scope: EditorScope) {
    return flowId === scope.flowId && isFlowScopeVisible(scope) && canEditFlow() && canCopilot;
  }

  function onPreview(scope: EditorScope, proposal: FlowProposal | null) {
    if (!isCopilotVisible(scope) || flowEditorState.graphWriteHeld) return false;
    if (!proposal) {
      clearFlowProposalPreview();
      if (backup) {
        setNodes(backup.nodes);
        setEdges(backup.edges);
        backup = null;
      }
      flowEditorState.previewDiff = null;
      return true;
    }
    const proposed = proposal.flow;
    if (!backup) backup = { nodes: [...flowEditorState.nodes], edges: [...flowEditorState.edges] };
    flowEditorState.previewDiff = diffFlow(backup, proposed);
    // Merge backup ∪ proposed so removed items still render (as red-ringed ghosts).
    const nById = new Map(backup.nodes.map((n) => [n.id, n]));
    for (const n of proposed.nodes) nById.set(n.id, n);
    const eById = new Map(backup.edges.map((e) => [e.id, e]));
    for (const e of proposed.edges) eById.set(e.id, e);
    previewFlowProposal(proposal.baseUpdatedAt, [...nById.values()], [...eById.values()]);
    return true;
  }

  async function onApply(scope: EditorScope, proposal: FlowProposal) {
    if (!isCopilotVisible(scope)) return false;
    const finish = beginFlowProposalApply(scope, proposal);
    if (!finish) return false;
    operationError = null;
    let result: unknown;
    try {
      result = await jsonMutation({
        input: `/api/flows/${recordPathSegment(scope.flowId)}`,
        init: {
          method: 'PUT',
          headers: copilotHeaders(scope),
          body: JSON.stringify({
            nodes: proposal.flow.nodes,
            edges: proposal.flow.edges,
            expectedUpdatedAt: proposal.baseUpdatedAt,
          }),
        },
      });
    } catch (error) {
      const recovered = finish(false);
      if (!isCopilotVisible(scope)) return false;
      if (
        recovered &&
        error instanceof ApiError &&
        error.status === 409 &&
        typeof error.details === 'object' &&
        error.details !== null &&
        'code' in error.details &&
        error.details.code === FLOW_VERSION_CONFLICT
      ) {
        // Refresh the saved graph only after keeping the exact proposal for download.
        retryLoad += 1;
      } else {
        operationError = mutationErrorMessage(error, m.common_error());
      }
      return false;
    }
    const finalized = finish(true);
    if (!isCopilotVisible(scope)) return false;
    const adopted = commitFlowProposal(scope, proposal, result, finalized);
    if (adopted || !finalized) backup = null;
    else retryLoad += 1;
    return true;
  }

  const copilot = $derived.by(() => {
    const scope = canCopilot ? captureFlowScope() : null;
    if (!scope?.orgId || !scope.actorId) return null;
    return {
      flowId: scope.flowId,
      headers: copilotHeaders(scope),
      onpreview: (next: FlowProposal) => onPreview(scope, next),
      onapply: (next: FlowProposal) => onApply(scope, next),
      onreject: () => onPreview(scope, null),
    };
  });
</script>

<PageShell archetype="canvas" scroll="none" variant="canvas">
  <PageHeader
    title={(!flowLoading && flowEditorState.flowName) || m.flow_untitledFlow()}
    subtitle={canEdit ? undefined : m.flow_readOnlyDescription()}
    sticky={false}
  >
    {#snippet leading()}
      <Button variant="ghost" size="sm" shape="icon" onclick={back.go} aria-label={back.label}>
        {#snippet icon()}<ArrowLeft size={iconSizes.md} aria-hidden="true" />{/snippet}
      </Button>
    {/snippet}
    {#snippet secondaryActions()}
      {#if !canEdit}
        <Badge variant="neutral" size="sm">{m.flow_readOnly()}</Badge>
      {:else if !flowLoading && !loadError}
        <Input
          aria-label={m.flow_name()}
          value={flowEditorState.flowName}
          size="sm"
          oninput={handleNameInput}
        />
      {/if}
      {#if !flowLoading && flowEditorState.flowPluginId}
        <Badge variant="neutral" size="sm">
          {flowEditorState.flowPluginId}
        </Badge>
      {/if}
      {#if canEdit && flowEditorState.relationshipMode}
        <Badge variant="semantic" value="warning" size="sm">
          {m.flow_relationshipMode()}
        </Badge>
      {:else if canEdit && flowEditorState.isDirty}
        <Badge variant="neutral" size="sm">{m.flow_unsaved()}</Badge>
      {/if}
    {/snippet}
    {#snippet primaryActions()}
      {#if canEdit && !flowLoading && !loadError && hasTrigger}
        <Button
          variant={flowEditorState.flowActive ? 'danger' : 'primary'}
          size="sm"
          loading={isActivating}
          disabled={!!activation && !isActivating}
          onclick={handleActivate}
        >
          {flowEditorState.flowActive ? m.flow_deactivate() : m.flow_activate()}
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if !flowLoading && flowId === flowEditorState.flowId && flowDraftRecoveryAvailable()}
    <div class="operation-error">
      <p role="status">
        {flowEditorState.draftInMemory ? m.flow_draftInMemory() : m.flow_draftConflict()}
      </p>
      <Button variant="secondary" size="sm" onclick={downloadFlowDrafts}>
        {m.flow_downloadDrafts()}
      </Button>
    </div>
  {/if}

  {#if operationError}
    <p class="operation-error" role="alert">{operationError}</p>
  {/if}

  {#if canEdit}
    <div class="mobile-editor-controls">
      <Button variant="secondary" size="sm" onclick={() => (paletteOpen = !paletteOpen)}>
        {#snippet icon()}<PanelLeft size={iconSizes.sm} aria-hidden="true" />{/snippet}
        {m.flow_palette()}
      </Button>
      {#if canCopilot && flowEditorState.flowId}
        <Button variant="secondary" size="sm" onclick={() => (copilotOpen = !copilotOpen)}>
          {#snippet icon()}<Sparkles size={iconSizes.sm} aria-hidden="true" />{/snippet}
          {m.flow_copilot_title()}
        </Button>
      {/if}
    </div>
  {/if}

  <PageBody padding="none" scroll="none" class="flow-editor-body">
    <AsyncBoundary
      state={flowLoading
        ? { kind: 'loading' }
        : loadError
          ? {
              kind: 'error',
              title: m.common_error(),
              description: loadError,
              retry: () => {
                retryLoad += 1;
              },
            }
          : { kind: 'ready' }}
      class="flow-boundary"
    >
      <div class="editor-stage">
        <div class:mobile-open={canEdit && paletteOpen} class="palette-pane">
          {#if canEdit}
            <div class="mobile-pane-header">
              <span>{m.flow_palette()}</span>
              <Button variant="ghost" size="sm" onclick={() => (paletteOpen = false)}>
                {m.flow_collapsePalette()}
              </Button>
            </div>
          {/if}
          <FlowSidebar {canEdit} />
        </div>

        <div class="canvas-stack">
          <FlowCanvas />
          {#if flowEditorState.consoleOpen}
            <ConsolePanel />
          {/if}
        </div>

        {#if canCopilot && flowEditorState.flowId}
          <div class:mobile-open={copilotOpen} class="copilot-pane">
            <div class="mobile-pane-header">
              <span>{m.flow_copilot_title()}</span>
              <Button variant="ghost" size="sm" onclick={() => (copilotOpen = false)}>
                {m.common_close()}
              </Button>
            </div>
            {#if copilot}
              <FlowCopilotPanel {...copilot} paused={flowEditorState.graphWriteHeld} />
            {/if}
          </div>
        {/if}
      </div>
    </AsyncBoundary>
  </PageBody>
</PageShell>

{#if canEdit && flowEditorState.contextMenu.open}
  <Layer tier="dropdown" portal position="fixed" class="context-backdrop-layer">
    <div
      class="context-backdrop"
      role="presentation"
      onclick={() => (flowEditorState.contextMenu.open = false)}
      oncontextmenu={(event) => {
        event.preventDefault();
        flowEditorState.contextMenu.open = false;
      }}
    ></div>
  </Layer>
  <Layer tier="popover" portal position="fixed">
    <div
      use:floatingLayer
      style:left={`${flowEditorState.contextMenu.x}px`}
      style:top={`${flowEditorState.contextMenu.y}px`}
      class="context-menu"
      role="menu"
    >
      {#if nodeHasConfig(flowEditorState.nodes.find((node) => node.id === flowEditorState.contextMenu.nodeId))}
        <Button
          variant="ghost"
          size="sm"
          class="context-action"
          role="menuitem"
          onclick={() => {
            if (flowEditorState.contextMenu.nodeId)
              openNodeConfig(flowEditorState.contextMenu.nodeId);
            flowEditorState.contextMenu.open = false;
          }}
        >
          {m.common_configure()}
        </Button>
      {/if}
      <Button
        variant="ghost"
        size="sm"
        class="context-action"
        role="menuitem"
        onclick={() => {
          if (flowEditorState.contextMenu.nodeId) duplicateNode(flowEditorState.contextMenu.nodeId);
          flowEditorState.contextMenu.open = false;
        }}
      >
        {#snippet icon()}<Copy size={iconSizes.xs} aria-hidden="true" />{/snippet}
        {m.flow_duplicate()}
      </Button>
      <Button
        variant="danger"
        size="sm"
        class="context-action"
        role="menuitem"
        onclick={() => {
          if (flowEditorState.contextMenu.nodeId) deleteNode(flowEditorState.contextMenu.nodeId);
          flowEditorState.contextMenu.open = false;
        }}
      >
        {#snippet icon()}<Trash2 size={iconSizes.xs} aria-hidden="true" />{/snippet}
        {m.common_delete()}
      </Button>
    </div>
  </Layer>
{/if}

<style>
  .operation-error {
    padding: var(--space-2) var(--space-page-gutter);
    border-bottom: 1px solid var(--color-danger-border);
    color: var(--color-danger-fg);
    background: var(--color-danger-surface);
    font-size: var(--font-size-caption);
    line-height: var(--line-height-compact);
  }

  :global(.flow-editor-body),
  :global(.flow-boundary),
  .editor-stage,
  .canvas-stack,
  .palette-pane,
  .copilot-pane {
    display: flex;
    min-width: 0;
    min-height: 0;
  }

  :global(.flow-editor-body),
  :global(.flow-boundary),
  .canvas-stack {
    flex: 1;
  }

  :global(.flow-boundary),
  .canvas-stack,
  .palette-pane,
  .copilot-pane {
    flex-direction: column;
  }

  .editor-stage {
    position: relative;
    flex: 1;
    overflow: hidden;
  }

  .mobile-editor-controls,
  .mobile-pane-header {
    display: none;
  }

  .context-backdrop {
    position: fixed;
    inset: 0;
  }

  .context-menu {
    position: fixed;
    display: flex;
    min-width: 12rem;
    padding: var(--space-1);
    flex-direction: column;
    gap: var(--space-0-5);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-lg);
    background: var(--color-surface-3);
    box-shadow: var(--shadow-elevation-3);
  }

  :global(.context-action) {
    width: 100%;
    justify-content: flex-start;
  }

  @media (max-width: 767.98px) {
    .mobile-editor-controls {
      display: flex;
      padding: var(--space-2) var(--space-page-gutter);
      gap: var(--space-control-gap);
      overflow-x: auto;
      border-bottom: 1px solid var(--color-border-subtle);
      background: var(--color-surface-1);
    }

    .palette-pane,
    .copilot-pane {
      position: absolute;
      inset: 0;
      display: none;
      z-index: var(--layer-popover);
      background: var(--color-canvas);
    }

    .palette-pane.mobile-open,
    .copilot-pane.mobile-open {
      display: flex;
    }

    .mobile-pane-header {
      display: flex;
      min-height: var(--control-height-touch);
      padding-inline: var(--space-page-gutter);
      align-items: center;
      justify-content: space-between;
      gap: var(--space-control-gap);
      border-bottom: 1px solid var(--color-border-subtle);
      color: var(--color-text-primary);
      background: var(--color-surface-1);
      font-size: var(--font-size-section-title);
      font-weight: var(--font-weight-semibold);
    }

    .palette-pane :global(aside),
    .copilot-pane :global(aside) {
      width: 100%;
      flex: 1;
    }
  }
</style>
