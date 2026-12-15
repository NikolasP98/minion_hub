<script lang="ts">
  import { sessionShown } from '$lib/state/whatsapp-switch.svelte';
  import { Button } from '$lib/components/ui';
  import DetailHeader from '$lib/components/layout/DetailHeader.svelte';
  import SessionDropdown from '../sessions/SessionDropdown.svelte';
  import SessionViewer from '../sessions/SessionViewer.svelte';
  import SessionKanban from '../sessions/SessionKanban.svelte';
  import ChatPanel from '../chat/ChatPanel.svelte';
  import AgentSettingsPanel from './AgentSettingsPanel.svelte';
  import AgentDashboard from './AgentDashboard.svelte';
  import SessionMonitor from '../sessions/SessionMonitor.svelte';
  import AgentFiles from './AgentFiles.svelte';
  import AgentMemoryPanel from './AgentMemoryPanel.svelte';
  import AgentPromptSimulator from './AgentPromptSimulator.svelte';
  import AgentCapabilitiesPanel from './AgentCapabilitiesPanel.svelte';
  import PiAgentTab from './PiAgentTab.svelte';
  import { ui } from '$lib/state/ui/ui.svelte';
  import * as m from '$lib/paraglide/messages';
  import { gatewayMethodAllowed } from '$lib/services/gateway/platform-admin-methods';
  import { gw } from '$lib/state/gateway/gateway-data.svelte';
  import type { Agent } from '@minion-stack/shared';
  import type { SessionRow } from '../sessions/SessionsList.svelte';

  let { agentId, agent }: { agentId: string; agent: Agent } = $props();

  // Spec 045: workspace files and the prompt inspector are gateway-admin RPCs — hidden, not locked.
  const filesAllowed = $derived(gatewayMethodAllowed('agents.files.list'));
  const settingsAllowed = $derived(gatewayMethodAllowed('config.patch'));
  const promptAllowed = $derived(gatewayMethodAllowed('prompt.sections.list'));

  const mainSessionKey = $derived(`agent:${agentId}:main`);
  const selectedSessionKey = $derived(
    ui.selectedSessionKey && !sessionShown(ui.selectedSessionKey)
      ? mainSessionKey
      : ui.selectedSessionKey,
  );
  const isMainSession = $derived(selectedSessionKey === mainSessionKey);

  const selectedSessionRow: SessionRow | null = $derived.by(() => {
    const key = selectedSessionKey;
    if (!key) return null;
    const s = gw.sessions.find((sess) => sess.sessionKey === key);
    if (!s) return null;
    const now = Date.now();
    return {
      id: s.sessionKey,
      serverId: ui.selectedServerId ?? '',
      agentId: s.agentId ?? agentId,
      sessionKey: s.sessionKey,
      status: s.status ?? 'unknown',
      metadata: s.label || s.model ? JSON.stringify({ label: s.label, model: s.model }) : null,
      createdAt: s.createdAt ?? now,
      updatedAt: s.lastActiveAt ?? s.createdAt ?? now,
    };
  });
</script>

<div class="flex-1 min-h-0 flex flex-col overflow-hidden">
  <DetailHeader {agentId} {agent} />
  <SessionDropdown {agentId} serverId={ui.selectedServerId} />

  <!-- Tab bar -->
  <div class="shrink-0 flex items-center border-b border-border bg-bg2">
    <Button
      variant="ghost"
      type="button"
      class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
        {ui.activeAgentTab === 'dashboard'
        ? 'border-accent text-link'
        : 'border-transparent text-muted hover:text-foreground'}"
      onclick={() => (ui.activeAgentTab = 'dashboard')}
    >
      Overview
    </Button>
    <Button
      variant="ghost"
      type="button"
      class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
        {ui.activeAgentTab === 'chat'
        ? 'border-accent text-link'
        : 'border-transparent text-muted hover:text-foreground'}"
      onclick={() => (ui.activeAgentTab = 'chat')}
    >
      {m.agent_tabChat()}
    </Button>
    <Button
      variant="ghost"
      type="button"
      class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
        {ui.activeAgentTab === 'monitor'
        ? 'border-accent text-link'
        : 'border-transparent text-muted hover:text-foreground'}"
      onclick={() => (ui.activeAgentTab = 'monitor')}
    >
      {m.agent_tabMonitor()}
    </Button>
    {#if filesAllowed}
      <Button
        variant="ghost"
        type="button"
        class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
          {ui.activeAgentTab === 'files'
          ? 'border-accent text-link'
          : 'border-transparent text-muted hover:text-foreground'}"
        onclick={() => (ui.activeAgentTab = 'files')}
      >
        {m.agent_tabFiles()}
      </Button>
    {/if}
    {#if promptAllowed}
      <Button
        variant="ghost"
        type="button"
        class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
          {ui.activeAgentTab === 'prompt'
          ? 'border-accent text-link'
          : 'border-transparent text-muted hover:text-foreground'}"
        onclick={() => (ui.activeAgentTab = 'prompt')}
      >
        {m.agent_tabPrompt()}
      </Button>
    {/if}
    <Button
      variant="ghost"
      type="button"
      class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
        {ui.activeAgentTab === 'memory'
        ? 'border-accent text-link'
        : 'border-transparent text-muted hover:text-foreground'}"
      onclick={() => (ui.activeAgentTab = 'memory')}
    >
      {m.agent_tabMemory()}
    </Button>
    <Button
      variant="ghost"
      type="button"
      class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
        {ui.activeAgentTab === 'capabilities'
        ? 'border-accent text-link'
        : 'border-transparent text-muted hover:text-foreground'}"
      onclick={() => (ui.activeAgentTab = 'capabilities')}
    >
      Capabilities
    </Button>
    <Button
      variant="ghost"
      type="button"
      class="px-4 py-2 text-[length:var(--font-size-caption)] font-semibold border-b-2 transition-colors cursor-pointer
        {ui.activeAgentTab === 'orchestration'
        ? 'border-accent text-link'
        : 'border-transparent text-muted hover:text-foreground'}"
      onclick={() => (ui.activeAgentTab = 'orchestration')}
    >
      Orchestration
    </Button>
  </div>

  <!-- Main content: chat or monitor -->
  {#key ui.activeAgentTab}
    <div
      class="flex-1 min-h-0 flex flex-col overflow-hidden"
      style="animation: tab-slide-in 100ms ease-out"
    >
      {#if ui.activeAgentTab === 'dashboard'}
        <AgentDashboard {agentId} {agent} />
      {:else if ui.activeAgentTab === 'monitor'}
        <SessionKanban sessionKey={selectedSessionKey} serverId={ui.selectedServerId} />
        <SessionMonitor {agentId} sessionKey={selectedSessionKey} serverId={ui.selectedServerId} />
      {:else if ui.activeAgentTab === 'files' && filesAllowed}
        <AgentFiles {agentId} />
      {:else if ui.activeAgentTab === 'prompt' && promptAllowed}
        <AgentPromptSimulator {agentId} sessionKey={mainSessionKey} />
      {:else if ui.activeAgentTab === 'memory'}
        <AgentMemoryPanel {agentId} />
      {:else if ui.activeAgentTab === 'capabilities'}
        <AgentCapabilitiesPanel {agentId} />
      {:else if ui.activeAgentTab === 'orchestration'}
        <PiAgentTab {agentId} />
      {:else}
        {#if !isMainSession && selectedSessionKey}
          <SessionViewer
            serverId={ui.selectedServerId}
            sessionKey={selectedSessionKey}
            session={selectedSessionRow}
          />
        {/if}
        <ChatPanel {agentId} readonly={!isMainSession} />
      {/if}
    </div>
  {/key}
</div>

{#if ui.agentSettingsOpen && settingsAllowed}
  <AgentSettingsPanel {agentId} />
{/if}
