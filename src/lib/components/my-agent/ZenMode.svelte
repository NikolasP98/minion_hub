<script lang="ts">
  import Dialog from '$lib/components/ui/foundations/Dialog.svelte';
  import { iconSizes, Button, Kbd } from '$lib/components/ui';

  import * as m from '$lib/paraglide/messages';
  import { updateNote, setNoteIcon, type AgentNote } from '$lib/state/features/agent-notes.svelte';
  import type { EaselBlock, TextBlock } from '$lib/types/notes';
  import NoteBlocks from './NoteBlocks.svelte';
  import TodoChecklist from './TodoChecklist.svelte';
  import NoteImageStrip from './NoteImageStrip.svelte';
  import ImageLightbox from './ImageLightbox.svelte';
  import EaselBoard from './EaselBoard.svelte';
  import TranscribeButton from './TranscribeButton.svelte';
  import NoteIconButton from './NoteIconButton.svelte';
  import PolishMenu from './PolishMenu.svelte';
  import { runPolish } from '$lib/state/features/note-polish.svelte';
  import { hasFeature } from '$lib/access/premium';
  import { formatForDisplay } from '$lib/hotkeys';
  import { detectLang, countWords } from '$lib/utils/detect-lang';
  import { txPrefs, type NoteLang } from '$lib/state/features/transcription-prefs.svelte';
  import ZenSettingsMenu from './ZenSettingsMenu.svelte';
  import { Minimize2, Wand2 } from 'lucide-svelte';

  import { floatingLayer } from '$lib/components/ui/floating-layer.svelte';
  let { note, onclose }: { note: AgentNote | null; onclose: () => void } = $props();

  let lightboxSrc = $state<string | null>(null);
  let easelBlock = $state<{ note: AgentNote; block: EaselBlock } | null>(null);

  // The NoteBlocks instance — the header transcription controls feed its focused
  // text block (buffer/ghost live in that block's editor).
  type BlocksRef = {
    handleFinal: (t: string) => void;
    handleInterim: (t: string) => void;
    polishFocused: () => void;
    discardFocused: () => void;
    hasPendingFocused: () => boolean;
  };
  let blocksRef = $state<BlocksRef | undefined>();
  let polishMenuOpen = $state(false);

  // Held-modifier tracking for the corner hotkey helpers (highlight on hold).
  let heldAlt = $state(false);
  let heldMod = $state(false);
  function trackMods(e: KeyboardEvent) {
    heldAlt = e.altKey;
    heldMod = e.ctrlKey || e.metaKey;
  }

  const LANG_LABELS: Record<NoteLang, () => string> = {
    auto: () => m.note_langAuto(),
    es: () => m.note_langEs(),
    en: () => m.note_langEn(),
  };

  // Top-left meta: word count + detected language of the note body.
  const noteText = $derived(
    note && note.kind === 'note'
      ? note.blocks?.length
        ? note.blocks
            .filter((b): b is TextBlock => b.type === 'text')
            .map((b) => b.md)
            .join(' ')
        : (note.body ?? '')
      : '',
  );
  const wordCount = $derived(countWords(noteText));
  const detected = $derived(detectLang(noteText));

  // Bottom-left hotkey helpers; `group` is the modifier that lights the chip up.
  const HOTKEY_HINTS: { combo: string; label: () => string; group: 'alt' | 'mod' | null }[] = [
    { combo: formatForDisplay('Alt+Space'), label: () => m.note_hkAiComplete(), group: 'alt' },
    { combo: formatForDisplay('Mod+B'), label: () => m.note_formatBold(), group: 'mod' },
    { combo: formatForDisplay('Mod+I'), label: () => m.note_formatItalic(), group: 'mod' },
    { combo: '/', label: () => m.a11y1_insertBlock(), group: null },
    { combo: formatForDisplay('Escape'), label: () => m.note_minimize(), group: null },
  ];

  function onKey(e: KeyboardEvent) {
    trackMods(e);
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    // An open Zag menu (settings cog) handles its own Escape — don't minimize.
    if (document.querySelector('[data-scope="menu"][data-part="content"][data-state="open"]'))
      return;
    // Esc closes the polish menu first, then minimizes.
    if (polishMenuOpen) polishMenuOpen = false;
    else onclose();
  }
</script>

<svelte:window
  onkeydown={onKey}
  onkeyup={trackMods}
  onblur={() => {
    heldAlt = false;
    heldMod = false;
  }}
  onpointerdown={(e) => {
    if (polishMenuOpen && e.target instanceof Element && !e.target.closest('.zen-polish-wrap'))
      polishMenuOpen = false;
  }}
/>

{#if note}
  {@const current = note}
  <!-- A real modal (spec 152): the page behind is inert and focus returns when focus mode
       closes. Full-screen surface, so the shared dialog is `bare` with a clear backdrop.
       Escape stays with this component (polish menu first, then minimise). -->
  <Dialog
    open
    presentation="bare"
    backdrop="clear"
    title={m.note_focusMode()}
    hideClose
    guardDismiss={false}
    dismissible={false}
    {onclose}
  >
    <div class="zen">
      <div class="zen-header">
        <!-- Spec 043: polish and transcription are AI; not rendered without the plan. -->
        {#if current.kind === 'note' && hasFeature('ai')}
          <div class="zen-polish-wrap">
            <Button
              type="button"
              class="zen-polish {polishMenuOpen ? 'on' : ''}"
              title={m.note_polishTitle()}
              aria-haspopup="menu"
              aria-expanded={polishMenuOpen}
              onclick={() => (polishMenuOpen = !polishMenuOpen)}
            >
              <Wand2 size={iconSizes.sm} />
              {m.note_polish()}
            </Button>
            {#if polishMenuOpen}
              <div use:floatingLayer class="zen-polish-pop">
                <PolishMenu
                  onpick={(intent) => void runPolish(current, intent)}
                  onclose={() => (polishMenuOpen = false)}
                />
              </div>
            {/if}
          </div>
          <TranscribeButton
            allowTab={true}
            detectedLang={() => detected}
            onfinal={(t) => blocksRef?.handleFinal(t)}
            oninterim={(t) => blocksRef?.handleInterim(t)}
            onpolish={() => blocksRef?.polishFocused()}
            ondiscard={() => blocksRef?.discardFocused()}
            hasPending={() => blocksRef?.hasPendingFocused() ?? false}
          />
        {/if}
        {#if current.kind === 'note'}
          <ZenSettingsMenu />
        {/if}
        <Button
          type="button"
          class="zen-min"
          title={m.note_minimizeTitle()}
          aria-label={m.note_minimize()}
          onclick={onclose}
        >
          <Minimize2 size={18} />
        </Button>
      </div>

      <div class="zen-stage">
        <div class="zen-title-row">
          {#if current.kind === 'note'}
            <NoteIconButton
              icon={current.icon ?? ''}
              size={26}
              onpick={(v) => setNoteIcon(current.id, v)}
            />
          {/if}
          <input
            class="zen-title"
            placeholder={m.common_title?.()}
            value={current.title}
            oninput={(e) => updateNote(current.id, { title: e.currentTarget.value })}
            aria-label={m.common_title?.()}
          />
        </div>

        <div class="zen-body" id={`note-${current.id}`}>
          {#if current.kind === 'todo'}
            <TodoChecklist note={current} large />
          {:else}
            <NoteBlocks
              bind:this={blocksRef}
              note={current}
              onopeneasel={(block) => (easelBlock = { note: current, block })}
            />
          {/if}
        </div>

        <div class="zen-images">
          <NoteImageStrip note={current} onopen={(src) => (lightboxSrc = src)} />
        </div>
      </div>

      {#if current.kind === 'note' && txPrefs.showMeta}
        <!-- Top-left meta: word count + detected language. -->
        <div class="zen-meta">
          <span>{m.note_words({ count: wordCount })}</span>
          {#if detected}
            <span class="zen-meta-sep">·</span>
            <span>{LANG_LABELS[detected]()}</span>
          {/if}
        </div>
      {/if}
      {#if current.kind === 'note' && txPrefs.showHints}
        <!-- Subtle hotkey helpers; chips light up while their modifier is held. -->
        <div class="zen-hints" aria-hidden="true">
          {#each HOTKEY_HINTS as hint (hint.combo)}
            <span
              class="zen-hint"
              class:hot={(hint.group === 'alt' && heldAlt) || (hint.group === 'mod' && heldMod)}
            >
              <Kbd presentation="bare">{hint.combo}</Kbd>
              {hint.label()}
            </span>
          {/each}
        </div>
      {/if}
    </div>
  </Dialog>
{/if}

<ImageLightbox src={lightboxSrc} onclose={() => (lightboxSrc = null)} />

{#if easelBlock}
  <EaselBoard note={easelBlock.note} block={easelBlock.block} onclose={() => (easelBlock = null)} />
{/if}

<style>
  .zen {
    position: fixed;
    inset: 0;
    z-index: var(--layer-debug);
    overflow-y: auto;
    background: radial-gradient(120% 100% at 50% 0%, var(--color-bg2), var(--color-bg));
    backdrop-filter: blur(10px);
    display: flex;
    justify-content: center;
  }
  .zen-stage {
    width: min(720px, 92vw);
    margin: var(--space-12) 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .zen-title-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-left: calc(-1 * var(--space-1));
  }
  .zen-title {
    flex: 1;
    min-width: 0;
    width: 100%;
    background: transparent;
    border: none;
    outline: none;
    color: var(--color-foreground);
    font-size: var(--font-size-display);
    font-weight: 650;
    letter-spacing: -0.01em;
    font-family: inherit;
    padding: 0;
  }
  .zen-title::placeholder {
    color: color-mix(in srgb, var(--color-foreground) 22%, transparent);
  }
  .zen-body {
    font-size: var(--font-size-page-title);
    line-height: 1.7;
  }
  /* Make the embedded editor breathe in focus mode. */
  .zen-body :global(.note-editor) {
    font-size: var(--font-size-page-title);
    line-height: 1.7;
    color: color-mix(in srgb, var(--color-foreground) 90%, transparent);
  }
  .zen-body :global(.note-editor .ProseMirror) {
    min-height: 40vh;
  }
  /* Keep the inline transcript ghost the same size as the focus-mode body. */
  .zen-body :global(.transcript-ghost) {
    font-size: var(--font-size-page-title);
    line-height: 1.7;
  }
  .zen-images {
    margin-top: var(--space-1);
    border-top: 1px solid var(--color-border);
    padding-top: var(--space-3);
  }
  .zen-header {
    position: fixed;
    top: 16px;
    right: 18px;
    z-index: var(--layer-sticky);
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  /* Note-polish trigger. */
  .zen-polish-wrap {
    position: relative;
    display: inline-flex;
  }
  .zen-polish-pop {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    z-index: var(--layer-sticky);
  }
  :global(.zen-polish) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-3);
    font-size: var(--font-size-caption);
    font-family: inherit;
    border-radius: var(--radius-lg);
    cursor: pointer;
    color: color-mix(in srgb, var(--color-purple) 90%, transparent);
    background: color-mix(in srgb, var(--color-purple) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-purple) 28%, transparent);
    transition:
      color var(--duration-fast) ease,
      background var(--duration-fast) ease,
      border-color var(--duration-fast) ease;
  }
  :global(.zen-polish):hover,
  :global(.zen-polish.on) {
    color: var(--color-foreground);
    background: color-mix(in srgb, var(--color-purple) 22%, transparent);
    border-color: color-mix(in srgb, var(--color-purple) 55%, transparent);
  }
  /* Minimize button — borderless, subtle, icon highlights on hover. */
  :global(.zen-min) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-2);
    border-radius: var(--radius-xl);
    cursor: pointer;
    color: color-mix(in srgb, var(--color-foreground) 40%, transparent);
    background: transparent;
    border: none;
    transition:
      color var(--duration-fast) ease,
      background var(--duration-fast) ease;
  }
  :global(.zen-min):hover {
    color: var(--color-foreground);
    background: color-mix(in srgb, var(--color-foreground) 8%, transparent);
  }
  /* Top-left meta (word count + detected language). */
  .zen-meta {
    position: fixed;
    top: 24px;
    left: 18px;
    z-index: var(--layer-sticky);
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--font-size-caption);
    color: color-mix(in srgb, var(--color-foreground) 32%, transparent);
    pointer-events: none;
  }
  .zen-meta-sep {
    color: color-mix(in srgb, var(--color-foreground) 20%, transparent);
  }
  /* Bottom-left hotkey helpers. */
  .zen-hints {
    position: fixed;
    left: 18px;
    bottom: 16px;
    z-index: var(--layer-sticky);
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-1);
    pointer-events: none;
  }
  .zen-hint {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--font-size-caption);
    color: color-mix(in srgb, var(--color-foreground) 30%, transparent);
    transition: color var(--duration-fast) ease;
  }
  .zen-hint :global(kbd) {
    font-family: ui-monospace, monospace;
    font-size: var(--font-size-telemetry);
    padding: var(--space-0-5) var(--space-1);
    border-radius: var(--radius-sm);
    border: 1px solid color-mix(in srgb, var(--color-foreground) 14%, transparent);
    background: color-mix(in srgb, var(--color-foreground) 4%, transparent);
    color: color-mix(in srgb, var(--color-foreground) 45%, transparent);
    transition:
      color var(--duration-fast) ease,
      border-color var(--duration-fast) ease,
      background var(--duration-fast) ease;
  }
  .zen-hint.hot {
    color: color-mix(in srgb, var(--color-foreground) 75%, transparent);
  }
  .zen-hint.hot :global(kbd) {
    color: var(--color-link);
    border-color: color-mix(in srgb, var(--color-accent) 55%, transparent);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }
</style>
