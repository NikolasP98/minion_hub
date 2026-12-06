<script lang="ts">
  import { tick } from 'svelte';
  import {
    X,
    Flame,
    AlertTriangle,
    Minus,
    Leaf,
    ChevronDown,
    ChevronUp,
    ImagePlus,
    Bug,
    Trash2,
  } from 'lucide-svelte';
  import {
    bugReporter,
    submitReport,
    cancelReport,
    handlePaste,
    removePastedImage,
    minimizeReport,
    restoreReport,
    handleEsc,
  } from '$lib/state/ui/bug-reporter.svelte';
  import * as m from '$lib/paraglide/messages';
  import { iconSizes, Button } from '$lib/components/ui';
  import Dialog from '$lib/components/ui/foundations/Dialog.svelte';
  import DraggableWindow from '$lib/components/ui/foundations/DraggableWindow.svelte';

  let screenshotOpen = $state(false);
  let minimizedPill = $state<HTMLDivElement>();

  // The report opens docked bottom-right, where the old card sat (420 wide, 20 px margins).
  const WIN_W = 420;
  const WIN_MAX_H = 660;
  let winX = $state(0);
  let winY = $state(0);
  let winH = $state(WIN_MAX_H);

  const isOpen = $derived(bugReporter.phase === 'previewing');
  $effect.pre(() => {
    if (!isOpen) return;
    winH = Math.min(WIN_MAX_H, window.innerHeight - 40);
    winX = Math.max(8, window.innerWidth - WIN_W - 20);
    winY = Math.max(8, window.innerHeight - winH - 20);
  });
  const isMinimized = $derived(bugReporter.phase === 'minimized');
  const showFlash = $derived(bugReporter.flashVisible);

  function handleKeydown(e: KeyboardEvent) {
    // The lightbox's own Escape closes only the lightbox, not the report under it.
    if (e.key === 'Escape' && !screenshotOpen && (isOpen || isMinimized)) {
      e.preventDefault();
      handleEsc();
    }
  }

  function openScreenshotDialog() {
    screenshotOpen = true;
  }

  async function minimizeDraft() {
    minimizeReport();
    await tick();
    // A restore button is replaced when the draft expands. If the shared window
    // couldn't restore focus to its original opener, focus the newly mounted pill.
    if (document.activeElement === document.body) minimizedPill?.querySelector('button')?.focus();
  }

  const severityOptions = $derived([
    {
      value: 'critical' as const,
      label: m.bug_severityCritical(),
      Icon: Flame,
      color: 'text-destructive',
    },
    {
      value: 'high' as const,
      label: m.bug_severityHigh(),
      Icon: AlertTriangle,
      color: 'text-warning',
    },
    { value: 'medium' as const, label: m.bug_severityMedium(), Icon: Minus, color: 'text-link' },
    { value: 'low' as const, label: m.bug_severityLow(), Icon: Leaf, color: 'text-success' },
  ] as const);

  const logLevelDot: Record<string, string> = {
    error: 'bg-destructive',
    warn: 'bg-warning',
    info: 'bg-accent',
    log: 'bg-muted-foreground',
  };
</script>

<svelte:window onkeydown={handleKeydown} onpaste={handlePaste} />

<!-- Camera flash overlay -->
{#if showFlash}
  <div
    data-no-capture
    class="fixed inset-0 z-[var(--layer-debug)] pointer-events-none"
    style="background: color-mix(in srgb, var(--color-warning-fg) 12%, var(--color-text-primary)); animation: camera-flash var(--duration-normal) var(--ease-exit) forwards;"
  ></div>
{/if}

<!-- Card overlay -->
{#if isOpen}
  <!-- Backdrop (click to minimize) -->
  <Button
    variant="ghost"
    size="xs"
    data-no-capture
    class="fixed inset-0 !h-auto z-[var(--layer-command)] cursor-default"
    onclick={minimizeReport}
    aria-label={m.a11y_minimize_bug_reporter()}
    tabindex={-1}
  ></Button>

  <!-- Non-blocking by design: the page stays usable while the report is open, so the shared
       non-modal DraggableWindow (named, takes focus, gives it back). Its Close and Escape
       minimize the draft (as before); the trash button discards it. -->
  <DraggableWindow
    open
    title={m.bug_title()}
    keyboardInstructions={m.bug_windowInstructions()}
    compactPresentation="sheet"
    bind:x={winX}
    bind:y={winY}
    width={WIN_W}
    bind:height={winH}
    onclose={minimizeDraft}
  >
    {#snippet toolbar()}
      <Button
        variant="ghost"
        size="xs"
        onclick={cancelReport}
        class="text-muted hover:text-destructive transition-colors p-0.5 rounded"
        aria-label={m.a11y_discard_report()}
      >
        <Trash2 size={iconSizes.sm} />
      </Button>
    {/snippet}
    <div class="flex flex-col h-full min-h-0">
      <div class="p-4 space-y-4 flex-1 min-h-0 overflow-y-auto">
        <!-- Screenshot thumbnail -->
        {#if bugReporter.screenshotDataUrl}
          <Button
            variant="ghost"
            size="xs"
            onclick={openScreenshotDialog}
            class="w-full !h-auto aspect-video rounded-lg overflow-hidden border border-border hover:border-accent/40 transition-colors cursor-pointer [&>span]:w-full [&>span]:h-full"
          >
            <img
              src={bugReporter.screenshotDataUrl}
              alt={m.bug_screenshotPreviewAlt()}
              class="w-full h-full object-cover"
            />
          </Button>
        {:else}
          <div
            class="w-full aspect-video rounded-lg border border-border bg-bg3 flex items-center justify-center text-muted-foreground text-xs"
          >
            {m.bug_noScreenshot()}
          </div>
        {/if}

        <!-- Pasted images -->
        {#if bugReporter.pastedImages.length > 0}
          <div>
            <p class="text-xs text-muted mb-1.5 flex items-center gap-1">
              <ImagePlus size={iconSizes.xs} />
              Pasted images ({bugReporter.pastedImages.length})
            </p>
            <div class="flex flex-wrap gap-2">
              {#each bugReporter.pastedImages as img, i}
                <div
                  class="relative group w-20 h-20 rounded-lg overflow-hidden border border-border"
                >
                  <img
                    src={img}
                    alt={m.a11y_pasted_image({ number: i + 1 })}
                    class="w-full h-full object-cover"
                  />
                  <Button
                    variant="ghost"
                    size="xs"
                    onclick={() => removePastedImage(i)}
                    class="absolute top-0.5 right-0.5 p-0.5 rounded-full bg-bg/80 text-muted hover:text-foreground opacity-0 group-hover:opacity-100 transition-opacity"
                    aria-label={m.noteImageStrip_removeImage()}
                  >
                    <X size={iconSizes.xs} />
                  </Button>
                </div>
              {/each}
            </div>
          </div>
        {:else if bugReporter.phase === 'previewing'}
          <p class="text-[length:var(--font-size-label)] text-muted-strong text-center">
            Paste images from clipboard (Ctrl+V)
          </p>
        {/if}

        <!-- Console logs (collapsible) -->
        {#if bugReporter.consoleLogs.length > 0}
          <div class="border border-border rounded-lg overflow-hidden">
            <Button
              variant="ghost"
              size="xs"
              onclick={() => (bugReporter.logsCollapsed = !bugReporter.logsCollapsed)}
              class="w-full !h-auto flex items-center justify-between px-3 py-2 text-xs font-medium text-muted hover:text-foreground transition-colors [&>span]:w-full [&>span]:justify-between"
            >
              <span>{m.bug_consoleLogs({ count: bugReporter.consoleLogs.length })}</span>
              {#if bugReporter.logsCollapsed}
                <ChevronDown size={iconSizes.sm} />
              {:else}
                <ChevronUp size={iconSizes.sm} />
              {/if}
            </Button>

            {#if !bugReporter.logsCollapsed}
              <div class="max-h-40 overflow-y-auto border-t border-border" role="log">
                {#each bugReporter.consoleLogs.slice(-30) as entry}
                  <div
                    class="flex items-start gap-2 px-3 py-1 text-[length:var(--font-size-label)] font-mono text-muted hover:bg-bg3/50"
                  >
                    <span
                      class="shrink-0 mt-1 w-2 h-2 rounded-full {logLevelDot[entry.level] ??
                        'bg-muted-foreground'}"
                    ></span>
                    <span class="truncate">{entry.message}</span>
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        <!-- Severity picker -->
        <div role="radiogroup" aria-label={m.bug_severityLabel()}>
          <p class="text-xs text-muted mb-2">{m.bug_severityLabel()}</p>
          <div class="grid grid-cols-4 gap-1.5">
            {#each severityOptions as opt}
              <Button
                variant="ghost"
                size="xs"
                onclick={() => (bugReporter.severity = opt.value)}
                class="!h-auto flex flex-col items-center gap-1 px-2 py-2 rounded-lg border text-xs transition-all duration-[var(--duration-fast)] [&>span]:flex-col
                {bugReporter.severity === opt.value
                  ? 'border-accent bg-accent/10 text-foreground'
                  : 'border-border text-muted hover:border-border hover:text-foreground hover:bg-bg3'}"
                role="radio"
                aria-checked={bugReporter.severity === opt.value}
              >
                <opt.Icon size={iconSizes.md} class={opt.color} />
                <span>{opt.label}</span>
              </Button>
            {/each}
          </div>
        </div>

        <!-- Comment textarea -->
        <div>
          <label for="bug-comment" class="text-xs text-muted block mb-1.5"
            >{m.bug_commentLabel()}</label
          >
          <textarea
            id="bug-comment"
            bind:value={bugReporter.comment}
            placeholder={m.bug_commentPlaceholder()}
            rows={3}
            class="w-full px-3 py-2 text-sm bg-bg border border-border rounded-lg text-foreground placeholder:text-muted-strong focus:outline-none focus:border-focus-ring resize-none"
          ></textarea>
        </div>
      </div>

      <!-- Action row -->
      <div class="flex items-center justify-end gap-2 px-4 py-3 border-t border-border">
        <Button
          variant="ghost"
          size="xs"
          onclick={cancelReport}
          class="px-3 py-1.5 text-xs text-muted hover:text-foreground transition-colors rounded-md"
        >
          {m.common_cancel()}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          onclick={() => submitReport()}
          class="px-4 py-1.5 text-xs font-medium bg-accent text-accent-foreground rounded-md hover:bg-accent/90 transition-colors"
        >
          {m.bug_submit()}
        </Button>
      </div>
    </div>
  </DraggableWindow>
{/if}

<!-- Minimized pill -->
{#if isMinimized}
  <div
    bind:this={minimizedPill}
    data-no-capture
    class="fixed bottom-5 right-5 z-[var(--layer-debug)] flex items-center gap-2 bg-bg2 border border-border rounded-full shadow-lg overflow-hidden"
  >
    <Button
      variant="ghost"
      size="xs"
      onclick={restoreReport}
      class="flex items-center gap-2 px-4 py-2.5 hover:bg-bg3/50 transition-colors"
      aria-label={m.a11y_restore_bug_report()}
    >
      <Bug size={iconSizes.md} class="text-link" />
      <span class="text-xs font-medium text-foreground">Bug Draft</span>
      {#if bugReporter.comment}
        <span class="text-[length:var(--font-size-label)] text-muted truncate max-w-[120px]"
          >{bugReporter.comment.slice(0, 30)}</span
        >
      {/if}
    </Button>
    <Button
      variant="ghost"
      size="xs"
      onclick={cancelReport}
      class="px-2.5 py-2.5 text-muted hover:text-destructive hover:bg-bg3/50 transition-colors border-l border-border"
      aria-label={m.a11y_discard_report()}
      title="Discard"
    >
      <X size={iconSizes.sm} />
    </Button>
  </div>
{/if}

<!-- Full-size screenshot: the shared modal Dialog (named, Escape and a click outside close,
     focus returns to the thumbnail). The class keeps the lightbox's own size and backdrop. -->
<Dialog
  bind:open={screenshotOpen}
  presentation="bare"
  title={m.bug_screenshotFullAlt()}
  hideClose
  guardDismiss={false}
  class="!w-auto !max-w-[90vw] !max-h-[90vh] backdrop:!bg-[var(--color-overlay)] backdrop:!backdrop-filter-none"
>
  {#if bugReporter.screenshotDataUrl}
    <img
      src={bugReporter.screenshotDataUrl}
      alt={m.bug_screenshotFullAlt()}
      class="max-w-full max-h-[90vh] rounded-xl"
    />
  {/if}
</Dialog>
