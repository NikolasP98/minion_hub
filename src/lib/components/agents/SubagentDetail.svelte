<script lang="ts">
  import { Button } from '$lib/components/ui';
  import SessionMonitor from '../sessions/SessionMonitor.svelte';
  import SubagentMeta from './SubagentMeta.svelte';
  import { getSelectedSubagent, subagentState } from '$lib/state/features/subagent-data.svelte';
  import { ui } from '$lib/state/ui/ui.svelte';
  import * as m from '$lib/paraglide/messages';

  let activeTab = $state<'chat' | 'monitor' | 'meta'>('monitor');

  const selectedSubagent = $derived(getSelectedSubagent());
  const agentId = $derived(ui.selectedAgentId ?? '');
  const serverId = $derived(ui.selectedServerId);
</script>

<div class="flex flex-col h-full overflow-hidden bg-bg">
  {#if !selectedSubagent}
    <div
      class="flex-1 flex flex-col items-center justify-center gap-2.5 text-muted text-[length:var(--font-size-body)]"
    >
      <span class="text-[length:var(--font-size-display)] opacity-40">&larr;</span>
      <span>{m.subagent_selectToView()}</span>
    </div>
  {:else}
    <!-- Header with session info -->
    <div class="shrink-0 px-4 py-2 border-b border-border bg-bg2 flex items-center gap-3">
      <span class="text-[length:var(--font-size-caption)] font-medium truncate">
        {selectedSubagent.label ||
          selectedSubagent.key.split(':').pop() ||
          m.subagent_fallbackName()}
      </span>
      <span class="text-[length:var(--font-size-telemetry)] text-muted font-mono">
        {selectedSubagent.model ?? ''}
      </span>
    </div>

    <!-- Sub-tabs -->
    <div class="shrink-0 flex items-center border-b border-border bg-bg2">
      {#each [{ id: 'monitor', label: m.subagent_tabMonitor() }, { id: 'meta', label: m.subagent_tabMeta() }] as tab (tab.id)}
        <Button
          variant="ghost"
          type="button"
          class="px-4 py-1.5 text-[length:var(--font-size-telemetry)] font-semibold border-b-2 transition-colors cursor-pointer
						{activeTab === tab.id
            ? 'border-accent text-link'
            : 'border-transparent text-muted hover:text-foreground'}"
          onclick={() => (activeTab = tab.id as 'monitor' | 'meta')}
        >
          {tab.label}
        </Button>
      {/each}
    </div>

    <!-- Content -->
    <div class="flex-1 min-h-0 flex flex-col overflow-hidden">
      {#if activeTab === 'monitor'}
        <SessionMonitor {agentId} sessionKey={subagentState.selectedKey} {serverId} />
      {:else}
        <SubagentMeta session={selectedSubagent} />
      {/if}
    </div>
  {/if}
</div>
