<script lang="ts">
  import { iconSizes, Button } from '$lib/components/ui';
  import {
    flowEditorState,
    canEditFlow,
    flowHasOffSender,
    runFlow,
    saveFlow,
    toggleHistory,
  } from '$lib/state/features/flow-editor.svelte';
  import { Check, History, Loader, Play, Save } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';

  // Saving now would write the merged preview canvas, including the items it removes.
  const previewOpen = $derived(flowEditorState.previewDiff !== null);
  const senderOff = $derived(flowHasOffSender());

  async function handleSave() {
    await saveFlow();
  }
</script>

<!--
  Floating action island — anchored bottom-center over the canvas. Order:
  History · Test Run · Save. Build/test loop lives here; the publish/lifecycle
  control (Activate/Deactivate) stays in the top toolbar.
-->
<div
  class="pointer-events-none absolute bottom-6 left-1/2 z-[var(--layer-navigation)] -translate-x-1/2"
  role="toolbar"
  aria-label={m.a11y_flow_actions()}
>
  <div
    class="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border/80 bg-bg2/90 p-1.5 shadow-2xl shadow-black/40 backdrop-blur-md"
  >
    <!-- History (icon-only) -->
    <Button
      variant="ghost"
      onclick={toggleHistory}
      title="Run history"
      aria-label={m.flownode_runHistory()}
      aria-pressed={flowEditorState.historyOpen}
      class="flex h-[var(--control-height-md)] w-8 items-center justify-center rounded-full border transition-colors
        {flowEditorState.historyOpen
        ? 'border-accent/50 text-link bg-accent/10'
        : 'border-border text-muted hover:text-foreground hover:bg-bg3'}"
    >
      <History size={iconSizes.sm} />
    </Button>

    {#if canEditFlow()}
      <div class="h-5 w-px bg-border/60"></div>

      <!-- Test Run -->
      <Button
        variant="ghost"
        onclick={runFlow}
        disabled={flowEditorState.runPending || senderOff}
        class="flex h-[var(--control-height-md)] items-center gap-1.5 rounded-full border border-[var(--color-success-border)] px-4 text-xs font-medium text-[var(--color-success-fg)] transition-colors hover:bg-[var(--color-success-fg)]/10 disabled:cursor-default disabled:opacity-50"
      >
        {#if flowEditorState.isRunning}
          <Loader size={iconSizes.sm} class="animate-spin" />
        {:else}
          <Play size={iconSizes.sm} />
        {/if}
        {m.flow_testRun()}
      </Button>
      {#if senderOff}
        <span class="px-2 text-xs text-muted" role="status">{m.plugin_channel_off()}</span>
      {/if}

      <div class="h-5 w-px bg-border/60"></div>

      <!-- Save (icon-only, status-colored): spinner=saving, save=pending, check=up-to-date -->
      <Button
        variant="ghost"
        onclick={handleSave}
        disabled={flowEditorState.isSaving ||
          !flowEditorState.isDirty ||
          flowEditorState.graphWriteHeld ||
          previewOpen}
        title={flowEditorState.isSaving
          ? 'Saving…'
          : previewOpen
            ? m.flow_saveBlockedByPreview()
            : flowEditorState.isDirty
              ? 'Save changes'
              : 'All changes saved'}
        aria-label={flowEditorState.isSaving
          ? 'Saving'
          : previewOpen
            ? m.flow_saveBlockedByPreview()
            : flowEditorState.isDirty
              ? 'Save changes'
              : 'All changes saved'}
        class="flex h-[var(--control-height-md)] w-8 items-center justify-center rounded-full border transition-colors
        {flowEditorState.isDirty && !flowEditorState.isSaving && !previewOpen
          ? 'border-[var(--color-warning-border)] text-[var(--color-warning-fg)] hover:bg-[var(--color-warning-surface)]'
          : 'border-border text-muted/50 cursor-default'}"
      >
        {#if flowEditorState.isSaving}
          <Loader size={iconSizes.sm} class="animate-spin" />
        {:else if flowEditorState.isDirty}
          <Save size={iconSizes.sm} />
        {:else}
          <Check size={iconSizes.sm} />
        {/if}
      </Button>
    {/if}
  </div>
</div>
