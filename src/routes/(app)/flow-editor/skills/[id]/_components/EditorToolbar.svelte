<script lang="ts">
  import { iconSizes, Button, NumberInput, Spinner } from '$lib/components/ui';
  import {
    ArrowLeft,
    BookOpen,
    Check,
    Upload,
    Circle,
    AlertTriangle,
    XCircle,
    CheckCircle2,
    RotateCcw,
    Wrench,
    X,
    FlaskConical,
  } from 'lucide-svelte';
  import {
    skillEditorState,
    skillEditorDerived,
    scheduleSave,
    handlePublishClick,
    clearDryRun,
  } from '$lib/state/builder/skill-editor.svelte';
  import * as m from '$lib/paraglide/messages';
  import { createBackNav } from '$lib/nav/back-nav.svelte';
  import { adminOnlyPageHidden } from '$lib/services/gateway/platform-admin-methods';

  // Members can't open the flows list after the pass switch (spec 045 T038); skills live under Capabilities too.
  const back = adminOnlyPageHidden('/flow-editor')
    ? createBackNav('/capabilities?tab=skills', () => m.nav_capabilities())
    : createBackNav('/flow-editor', () => 'Flows');

  let { showDryRun = $bindable() }: { showDryRun: boolean } = $props();
</script>

<div class="editor-toolbar">
  <div class="flex items-center gap-3 min-w-0">
    <Button variant="ghost" type="button" onclick={back.go} class="back-link" title="Back to Flows">
      <ArrowLeft size={iconSizes.md} />
    </Button>

    <div class="h-5 w-px bg-border/60 shrink-0"></div>

    <div class="flex items-center gap-2 min-w-0">
      <BookOpen size={iconSizes.md} class="text-link shrink-0" />
      <span class="text-sm font-semibold text-foreground truncate">
        {skillEditorState.name}
      </span>
      <span class="status-badge {skillEditorState.status}">
        {skillEditorState.status}
      </span>
    </div>
  </div>

  <div class="flex items-center gap-2">
    <!-- Save status -->
    <span
      class="save-indicator"
      title={skillEditorState.saving
        ? m.builder_saving()
        : skillEditorState.dirty
          ? m.builder_unsavedChanges()
          : m.builder_saved()}
    >
      {#if skillEditorState.saving}
        <Spinner size="xs" />
        <span>{m.builder_saving()}</span>
      {:else if skillEditorState.dirty}
        <Circle size={8} class="dirty-dot" />
        <span>{m.builder_unsaved()}</span>
      {:else}
        <Check size={iconSizes.xs} class="saved-check" />
        <span>{m.builder_saved()}</span>
      {/if}
    </span>

    <div class="h-4 w-px bg-border/60"></div>

    <label class="max-cycles-control" title={m.builder_maxCycleIterations()}>
      <RotateCcw size={iconSizes.xs} class="max-cycles-icon" />
      <NumberInput
        presentation="bare"
        ariaLabel={m.builder_maxCycleIterations()}
        min={1}
        max={20}
        class="max-cycles-input"
        binding="controlled"
        nativeValue={skillEditorState.maxCycles}
        oninput={(e) => {
          skillEditorState.maxCycles = Math.max(
            1,
            parseInt((e.target as HTMLInputElement).value) || 1,
          );
          scheduleSave();
        }}
      />
    </label>

    <div class="h-4 w-px bg-border/60"></div>

    <Button
      variant="ghost"
      type="button"
      class="toolbar-btn {showDryRun ? 'active' : ''}"
      title={m.builder_testRunSkill()}
      onclick={() => {
        showDryRun = !showDryRun;
        if (!showDryRun) clearDryRun();
      }}
    >
      <FlaskConical size={iconSizes.sm} />
      <span class="hidden sm:inline">{m.builder_test()}</span>
    </Button>

    <Button
      variant="ghost"
      type="button"
      class="toolbar-btn validation-btn {skillEditorDerived.worstLevel}"
      title={skillEditorDerived.validationTooltip}
      onclick={() => {
        skillEditorState.showValidation = !skillEditorState.showValidation;
      }}
    >
      {#if skillEditorDerived.worstLevel === 'error'}
        <XCircle size={iconSizes.sm} />
      {:else if skillEditorDerived.worstLevel === 'warning'}
        <AlertTriangle size={iconSizes.sm} />
      {:else}
        <CheckCircle2 size={iconSizes.sm} />
      {/if}
      <span class="hidden sm:inline">{m.builder_validationTitle()}</span>
    </Button>
    <Button
      variant="ghost"
      type="button"
      class="toolbar-btn {skillEditorState.status === 'published' ? 'published' : 'primary'}"
      onclick={handlePublishClick}
      disabled={skillEditorDerived.validationCounts.errors > 0}
      loading={skillEditorState.publishing}
      title={skillEditorDerived.validationCounts.errors > 0
        ? m.builder_fixErrorsBeforePublish({ count: skillEditorDerived.validationCounts.errors })
        : skillEditorState.status === 'published'
          ? m.builder_republish()
          : m.builder_publish()}
    >
      <Upload size={iconSizes.sm} />
      <span class="hidden sm:inline"
        >{skillEditorState.status === 'published'
          ? m.builder_republish()
          : m.builder_publish()}</span
      >
    </Button>
  </div>
</div>

<style>
  .editor-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 2.75rem;
    padding: 0 var(--space-3);
    background: var(--color-bg2);
    border-bottom: 1px solid var(--color-border);
    flex-shrink: 0;
  }

  .back-link {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: var(--control-height-md);
    border-radius: var(--radius-md);
    color: var(--color-muted);
    transition: all var(--duration-fast) var(--ease-standard);
    background: none;
    border: none;
    cursor: pointer;
  }
  .back-link:hover {
    color: var(--color-foreground);
    background: var(--color-bg3);
  }

  .status-badge {
    display: inline-flex;
    align-items: center;
    padding: var(--space-0-5) var(--space-2);
    border-radius: var(--radius-full);
    font-size: var(--font-size-telemetry);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    flex-shrink: 0;
  }
  .status-badge.draft {
    color: var(--color-warning);
    background: color-mix(in srgb, var(--color-warning) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-warning) 25%, transparent);
  }
  .status-badge.published {
    color: var(--color-success);
    background: color-mix(in srgb, var(--color-success) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-success) 25%, transparent);
  }

  .toolbar-btn {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2);
    border-radius: var(--radius-md);
    font-size: var(--font-size-caption);
    font-weight: 500;
    border: none;
    cursor: pointer;
    transition: all var(--duration-fast) var(--ease-standard);
    font-family: inherit;
  }
  .toolbar-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .toolbar-btn.active {
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-accent) 25%, transparent);
  }
  .toolbar-btn.primary {
    color: white;
    background: var(--color-accent);
  }
  .toolbar-btn.primary:hover {
    filter: brightness(1.1);
  }
  .toolbar-btn.published {
    color: var(--color-success, var(--color-success-fg));
    background: color-mix(in srgb, var(--color-success, var(--color-success-fg)) 12%, transparent);
    border: 1px solid
      color-mix(in srgb, var(--color-success, var(--color-success-fg)) 25%, transparent);
  }
  .toolbar-btn.published:hover {
    background: color-mix(in srgb, var(--color-success, var(--color-success-fg)) 20%, transparent);
  }

  .save-indicator {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--font-size-caption);
    color: var(--color-muted);
    white-space: nowrap;
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-md);
    user-select: none;
  }
  :global(.dirty-dot) {
    color: var(--color-warning, var(--color-warning-fg));
    fill: var(--color-warning, var(--color-warning-fg));
  }
  :global(.saved-check) {
    color: var(--color-success, var(--color-success-fg));
  }

  .validation-btn.error {
    color: var(--color-danger-fg);
    border-color: var(--color-danger-border);
    background: var(--color-danger-surface);
  }
  .validation-btn.error:hover {
    background: var(--color-danger-surface);
  }
  .validation-btn.warning {
    color: var(--color-warning, var(--color-warning-fg));
    border-color: color-mix(
      in srgb,
      var(--color-warning, var(--color-warning-fg)) 30%,
      var(--color-border)
    );
    background: color-mix(in srgb, var(--color-warning, var(--color-warning-fg)) 8%, transparent);
  }
  .validation-btn.warning:hover {
    background: color-mix(in srgb, var(--color-warning, var(--color-warning-fg)) 15%, transparent);
  }
  .validation-btn.ok {
    color: var(--color-success, var(--color-success-fg));
    border-color: color-mix(
      in srgb,
      var(--color-success, var(--color-success-fg)) 30%,
      var(--color-border)
    );
    background: color-mix(in srgb, var(--color-success, var(--color-success-fg)) 8%, transparent);
  }
  .validation-btn.ok:hover {
    background: color-mix(in srgb, var(--color-success, var(--color-success-fg)) 15%, transparent);
  }

  .max-cycles-control {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    cursor: default;
    color: var(--color-muted);
    font-size: var(--font-size-caption);
  }
  .max-cycles-icon {
    opacity: 0.7;
    flex-shrink: 0;
  }
  .max-cycles-control :global(.max-cycles-input) {
    width: 2.5rem;
    padding: var(--space-1) var(--space-1);
    font-size: var(--font-size-caption);
    font-family: inherit;
    text-align: center;
    background: var(--color-bg2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    color: var(--color-foreground);
    appearance: textfield;
    -moz-appearance: textfield;
  }
  .max-cycles-control :global(.max-cycles-input::-webkit-inner-spin-button),
  .max-cycles-control :global(.max-cycles-input::-webkit-outer-spin-button) {
    -webkit-appearance: none;
  }
  .max-cycles-control :global(.max-cycles-input:focus) {
    outline: none;
    border-color: var(--color-focus-ring);
  }
</style>
