<script lang="ts">
  import { Select } from '$lib/components/ui';
  import AgentSelector from './AgentSelector.svelte';
  import { promptSections } from '$lib/state/features/prompt-sections.svelte';
  import type { PromptMode } from '@minion-stack/shared';

  const uid = $props.id();
  const modes: PromptMode[] = ['full', 'minimal', 'none'];

  function handleModeChange(value: string | number) {
    promptSections.mode = String(value) as PromptMode;
  }
</script>

<div class="flex items-center gap-2">
  <AgentSelector />
  <div class="h-4 w-px bg-border/60"></div>
  <label class="flex items-center gap-1.5 text-xs text-muted">
    <span id="{uid}-mode" class="font-medium">Mode</span>
    <Select
      labelledBy="{uid}-mode"
      size="sm"
      value={promptSections.mode}
      onchange={handleModeChange}
      class="bg-bg2 border border-border rounded px-1.5 py-0.5 text-xs focus:outline-none focus:border-focus-ring"
    >
      {#each modes as mode (mode)}
        <option value={mode}>{mode}</option>
      {/each}
    </Select>
  </label>
</div>
