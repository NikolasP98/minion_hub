<script lang="ts">
  import { Button, iconSizes } from '$lib/components/ui';

  import * as m from '$lib/paraglide/messages';
  import { Square, X } from 'lucide-svelte';
  import {
    readDragContext,
    hasDragContext,
    dragContextIcon,
    type DragContext,
  } from '$lib/utils/drag-context';
  import { isComposingEnter, submitOnModEnter } from '$lib/hotkeys';
  import { tick, untrack } from 'svelte';
  import { nativeFieldSizing } from '$lib/utils/field-sizing';
  import { detectTrigger, matches, type Suggestion } from '$lib/chat/chat-suggest';
  import { visibleAgents } from '$lib/state/gateway/gateway-data.svelte';
  import { agentSkillsState, loadAgentSkills } from '$lib/state/agents/agent-skills.svelte';
  import { getAliases, useAliasDirectory } from '$lib/state/features/aliases.svelte';
  import { channelPlugins, ensureChannelPlugins } from '$lib/state/features/channel-sources.svelte';
  import { conn } from '$lib/state/gateway';

  import { floatingLayer } from '$lib/components/ui/floating-layer.svelte';
  interface Props {
    onsubmit?: (
      text: string,
      mode: 'ask' | 'capture',
      contextChannels: readonly string[],
    ) => void | boolean | Promise<void | boolean>;
    ownerKey?: string | null;
    showContextChannel?: (channel: string) => boolean;
    placeholder?: string;
    /** Bindable draft text — lets the parent inject a quote (Reply action). */
    value?: string;
    /** Personal agent id — scopes the `/` skill suggestions. */
    agentId?: string | null;
    /** A reply is running: the Enter hint becomes a Stop button (spec 019 B). */
    running?: boolean;
    onstop?: () => void;
  }

  // The × is named after what it removes: its own label plus the chip's label, by id.
  const uid = $props.id();
  let {
    onsubmit,
    ownerKey = null,
    showContextChannel = () => true,
    placeholder = m.chat_askYourAgent(),
    value = $bindable(''),
    agentId = null,
    running = false,
    onstop,
  }: Props = $props();
  let focused = $state(false);
  let textarea = $state<HTMLTextAreaElement | null>(null);
  useAliasDirectory();

  // Context chips dragged in from the feed / notes panel. Their `text` blocks are
  // folded into the prompt on send so the agent gets the full reference.
  let chips = $state<DragContext[]>([]);
  let dragOver = $state(false);
  const contextAllowed = (chip: DragContext) =>
    chip.kind !== 'chat' || showContextChannel(chip.channel);
  const visibleChips = $derived(chips.filter(contextAllowed));

  $effect(() => {
    const visible = visibleChips;
    if (visible.length !== untrack(() => chips.length)) chips = visible;
  });

  // Mode is `capture` if the user holds modifier or prefixes with #.
  const mode = $derived<'ask' | 'capture'>(value.trimStart().startsWith('#') ? 'capture' : 'ask');

  function removeChip(i: number) {
    chips = visibleChips.filter((_, idx) => idx !== i);
  }

  // Build the outgoing message: dragged context blocks first, then the typed
  // text. Each block is wrapped in a labelled marker so the transcript can be
  // parsed back into chips for display (see parseUserContext in chat-rpc).
  // Labels must stay bracket-free — the gateway flattens newlines when it
  // records the turn, so `]` is the only reliable label terminator.
  function composed(text: string, submittedChips: readonly DragContext[]): string {
    // Committed reference chips fold back to their literal tokens at the front,
    // so the agent still sees `/skill` / `@mention` in the message.
    const refTokens = refs.map((r) => `${r.char}${r.value}`).join(' ');
    const body = refTokens ? (text ? `${refTokens} ${text}` : refTokens) : text;
    if (submittedChips.length === 0) return body;
    const ctx = submittedChips
      .map((c) => {
        const label = c.label.replace(/\[/g, '(').replace(/\]/g, ')');
        return `[Context ${c.kind}: ${label}]\n${c.text}\n[/Context]`;
      })
      .join('\n\n');
    return body ? `${ctx}\n\n${body}` : ctx;
  }

  let revision = 0;
  let submitting = false;
  let previousOwner: string | null | undefined;
  $effect(() => {
    if (previousOwner !== undefined && previousOwner !== ownerKey) {
      value = '';
      chips = [];
      refs = [];
      revision++;
    }
    previousOwner = ownerKey;
  });
  $effect(() => {
    void value;
    void chips;
    void refs;
    revision++;
  });

  async function send(effectiveMode: 'ask' | 'capture') {
    if (submitting) return;
    const text = value.trim();
    const submittedChips = visibleChips;
    // Allow sending with only dragged context or reference chips (no typed text).
    if (!text && submittedChips.length === 0 && refs.length === 0) return;
    const captured = revision;
    const owner = ownerKey;
    submitting = true;
    try {
      const channels = submittedChips.flatMap((chip) =>
        chip.kind === 'chat' ? [chip.channel] : [],
      );
      const result = await onsubmit?.(composed(text, submittedChips), effectiveMode, channels);
      if (result === false || owner !== ownerKey || captured !== revision) return;
      value = '';
      chips = [];
      refs = [];
      closeMenu();
    } finally {
      submitting = false;
    }
  }

  // ─── Smart-input popover (/ commands, @ mentions with dot notation) ──────────
  let caret = $state(0);
  let selIdx = $state(0);
  // Hydrate the suggestion sources once (skills need the agent id).
  $effect(() => {
    void ensureChannelPlugins();
  });
  $effect(() => {
    // Re-runs when the socket connects — an early load (pre-connect) would
    // cache an empty skill list and never retry.
    if (agentId && conn.connected) void loadAgentSkills(agentId);
  });

  function syncCaret() {
    caret = textarea?.selectionStart ?? value.length;
  }

  const trigger = $derived(detectTrigger(value, caret));

  // Committed references (a chosen `/skill` or `@mention`) become discrete pill
  // chips instead of inline text — visual confirmation the item was identified,
  // with its icon. The token is stripped from the textarea and folded back into
  // the outgoing message on send (see composed).
  interface RefChip {
    id: number;
    char: '/' | '@';
    value: string; // the token body, e.g. `notes.create` or `nikolas.whatsapp`
    label: string;
    icon: string;
  }
  let refs = $state<RefChip[]>([]);
  let refSeq = 0;

  function addRef(char: '/' | '@', value_: string, label: string, icon?: string) {
    if (refs.some((r) => r.char === char && r.value === value_)) return; // dedup
    refs = [...refs, { id: refSeq++, char, value: value_, label, icon: icon ?? '🧩' }];
  }
  function removeRef(id: number) {
    refs = refs.filter((r) => r.id !== id);
  }

  // Resolve a raw `/name` or `@name` token to its display meta, or null if it
  // isn't a known target — mirrors the suggestion sources below. Used to convert
  // a manually-typed token into a chip once the user completes it.
  function resolveRef(
    char: '/' | '@',
    name: string,
  ): { value: string; label: string; icon: string } | null {
    if (char === '/') {
      const s = agentSkillsState.skills.find((sk) => sk.skillKey === name);
      return s ? { value: s.skillKey, label: s.name || s.skillKey, icon: s.emoji || '🧩' } : null;
    }
    const dot = name.indexOf('.');
    if (dot === -1) {
      const a = visibleAgents.value.find((ag) => (ag.name || ag.id) === name);
      if (a) return { value: name, label: a.name || a.id, icon: '🤖' };
      if (getAliases().has(name)) return { value: name, label: name, icon: '👤' };
      return null;
    }
    const base = name.slice(0, dot);
    const ch = name.slice(dot + 1);
    const baseOk =
      visibleAgents.value.some((ag) => (ag.name || ag.id) === base) || getAliases().has(base);
    return baseOk && channelPlugins().some((cp) => cp.id === ch)
      ? { value: name, label: name, icon: '📡' }
      : null;
  }

  // After input, if the user just completed a `/`/`@` token with a trailing
  // boundary and it resolves to a known ref, lift it out into a chip.
  function maybeCommitTypedRef() {
    const pos = textarea?.selectionStart ?? value.length;
    if (pos < 1 || !/\s/.test(value[pos - 1] ?? '')) return; // only right after a boundary
    const pre = value.slice(0, pos - 1);
    const t = detectTrigger(pre, pre.length);
    if (!t || (t.char !== '/' && t.char !== '@') || !t.query) return;
    const meta = resolveRef(t.char, t.query);
    if (!meta) return;
    value = value.slice(0, t.start) + value.slice(pos); // drop token + the boundary
    addRef(t.char, meta.value, meta.label, meta.icon);
    void tick().then(() => {
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(t.start, t.start);
        caret = t.start;
      }
    });
  }

  const suggestions = $derived.by<Suggestion[]>(() => {
    const t = trigger;
    if (!t) return [];
    if (t.char === '/') {
      return agentSkillsState.skills
        .map((s) => ({
          value: s.skillKey,
          label: s.name || s.skillKey,
          detail: s.skillKey,
          icon: s.emoji || '🧩',
        }))
        .filter((s) => matches(`${s.value} ${s.label}`, t.query))
        .slice(0, 8);
    }
    if (t.char === '@') {
      const dot = t.query.indexOf('.');
      if (dot === -1) {
        const agents = visibleAgents.value.map((a) => ({
          value: a.name || a.id,
          label: a.name || a.id,
          detail: 'agent',
          icon: '🤖',
        }));
        const users = [...getAliases().keys()].map((al) => ({
          value: al,
          label: al,
          detail: 'user',
          icon: '👤',
        }));
        return [...agents, ...users].filter((s) => matches(s.value, t.query)).slice(0, 8);
      }
      // Dot notation: `@base.<channel>` — offer the base's channels.
      const base = t.query.slice(0, dot);
      const sub = t.query.slice(dot + 1);
      return channelPlugins()
        .filter((c) => matches(`${c.id} ${c.label}`, sub))
        .map((c) => ({
          value: `${base}.${c.id}`,
          label: `${base}.${c.id}`,
          detail: c.label,
          icon: '📡',
        }))
        .slice(0, 8);
    }
    return []; // `#` stays capture-mode; `!` is reserved — no picker.
  });

  const menuOpen = $derived(!!trigger && suggestions.length > 0);
  // Reset the highlight to the top row whenever the query changes (fresh filter).
  $effect(() => {
    void trigger?.query;
    void trigger?.char;
    selIdx = 0;
  });

  function closeMenu() {
    // Collapse by moving the caret past any trigger (detectTrigger re-evaluates).
    selIdx = 0;
  }

  async function choose(s: Suggestion) {
    const t = trigger;
    if (!t) return;
    // Commit a discrete ref chip and strip the typed token from the text.
    const before = value.slice(0, t.start);
    const after = value.slice(t.end);
    value = before + (after.startsWith(' ') ? after.slice(1) : after);
    addRef(t.char as '/' | '@', s.value, s.label, s.icon);
    await tick();
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(before.length, before.length);
      caret = before.length;
    }
  }

  // Popover-aware keys: arrows/enter/tab/escape drive the menu when it's open,
  // otherwise Enter sends. Mod+Enter always forces capture. Shift+Enter = newline.
  function onKeydown(e: KeyboardEvent) {
    if (isComposingEnter(e)) return;
    if (menuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selIdx = (selIdx + 1) % suggestions.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        selIdx = (selIdx - 1 + suggestions.length) % suggestions.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        void choose(suggestions[selIdx]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        caret = -1; // force-close until the caret moves again
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !(e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send(mode);
    }
  }

  // Mod+Enter (force capture) stays on the hotkeys attachment; plain Enter is
  // handled in onKeydown above so the popover can intercept it.
  const composeKeys = submitOnModEnter(() => send('capture'));

  function onDragOver(e: DragEvent) {
    if (!hasDragContext(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dragOver = true;
  }
  function onDragLeave() {
    dragOver = false;
  }
  function onDrop(e: DragEvent) {
    const ctx = readDragContext(e);
    if (!ctx) return;
    e.preventDefault();
    dragOver = false;
    if (!contextAllowed(ctx)) return;
    chips = [...visibleChips, ctx];
    textarea?.focus();
  }

  function autoGrow() {
    if (!textarea || nativeFieldSizing) return; // CSS grows it (see the @supports block)
    textarea.style.height = 'auto';
    const max = focused ? 96 : 52;
    textarea.style.height = Math.min(textarea.scrollHeight, max) + 'px';
  }

  $effect(() => {
    // value subscription triggers re-grow
    value;
    autoGrow();
  });
</script>

<div class="chat-input-wrap">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="chat-input"
    class:focused
    class:drag-over={dragOver}
    data-mode={mode}
    ondragover={onDragOver}
    ondragleave={onDragLeave}
    ondrop={onDrop}
  >
    {#if menuOpen}
      <div use:floatingLayer class="suggest" role="listbox" aria-label={m.chat_suggestions()}>
        {#each suggestions as s, i (s.value)}
          <Button
            type="button"
            class="sg-item {i === selIdx ? 'active' : ''}"
            role="option"
            aria-selected={i === selIdx}
            onmousedown={(e: MouseEvent) => {
              e.preventDefault();
              void choose(s);
            }}
            onmouseenter={() => (selIdx = i)}
          >
            <span class="sg-ic" aria-hidden="true">{s.icon ?? '•'}</span>
            <span class="sg-label">{s.label}</span>
            {#if s.detail}<span class="sg-detail">{s.detail}</span>{/if}
          </Button>
        {/each}
      </div>
    {/if}
    {#if visibleChips.length > 0}
      <div class="chips">
        {#each visibleChips as chip, i (i)}
          <span class="chip" title={chip.text}>
            <span class="chip-ic" aria-hidden="true">{dragContextIcon(chip.kind)}</span>
            <span class="chip-label" id="{uid}-chip-{i}">{chip.label}</span>
            <Button
              type="button"
              class="chip-x"
              id="{uid}-chip-{i}-x"
              aria-label={m.chat_removeContext()}
              aria-labelledby="{uid}-chip-{i}-x {uid}-chip-{i}"
              onclick={() => removeChip(i)}
            >
              <X size={iconSizes.xs} />
            </Button>
          </span>
        {/each}
      </div>
    {/if}
    <div class="input-row">
      <span class="prompt" aria-hidden="true">❯</span>
      {#each refs as r (r.id)}
        <span class="ref-pill" data-kind={r.char === '/' ? 'skill' : 'mention'}>
          <span class="ref-ic" aria-hidden="true">{r.icon}</span>
          <span class="ref-label" id="{uid}-ref-{r.id}">{r.label}</span>
          <Button
            type="button"
            class="chip-x"
            id="{uid}-ref-{r.id}-x"
            aria-label={m.chat_removeContext()}
            aria-labelledby="{uid}-ref-{r.id}-x {uid}-ref-{r.id}"
            onclick={() => removeRef(r.id)}
          >
            <X size={iconSizes.xs} />
          </Button>
        </span>
      {/each}
      <textarea
        bind:this={textarea}
        bind:value
        onfocus={() => (focused = true)}
        onblur={() => (focused = false)}
        {@attach composeKeys}
        onkeydown={onKeydown}
        onkeyup={syncCaret}
        onclick={syncCaret}
        oninput={() => {
          autoGrow();
          syncCaret();
          maybeCommitTypedRef();
        }}
        placeholder={visibleChips.length > 0 ? m.chat_addNoteOrSend() : placeholder}
        rows="1"
        aria-label={m.chat_chatWithYourAgent()}></textarea>
      {#if running && onstop}
        <Button
          variant="primary"
          shape="icon"
          size="xs"
          class="stop"
          aria-label={m.ai_stop()}
          title={m.ai_stop()}
          onclick={onstop}
        >
          <Square size={iconSizes.xs} fill="currentColor" strokeWidth={0} />
        </Button>
      {:else}
        <span class="kbd" aria-hidden="true">↵</span>
      {/if}
    </div>
    {#if dragOver}
      <span class="drop-hint" aria-hidden="true">{m.chat_dropToAddContext()}</span>
    {/if}
  </div>
</div>

<style>
  .chat-input-wrap {
    flex-shrink: 0;
    padding: 0;
    background: var(--color-bg);
  }

  /* Compact terminal input: tight box, uniform 1px outline (no accent left rail),
	   a mono prompt glyph does the framing. */
  .chat-input {
    position: relative;
    display: flex;
    flex-direction: column;
    /* Anchor the input row at the BOTTOM: attached chips stack above it and the
		   box grows upward, so the prompt + text never shift from their resting spot. */
    justify-content: flex-end;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    min-height: 40px;
    background: transparent;
    border: 1px solid color-mix(in srgb, var(--color-foreground) 10%, transparent);
    border-radius: var(--radius-lg);
    transition:
      border-color var(--duration-fast) ease,
      box-shadow var(--duration-fast) ease,
      background var(--duration-fast) ease;
  }

  .chat-input.focused {
    background: color-mix(in srgb, var(--color-foreground) 2.5%, transparent);
    box-shadow: var(--shadow-elevation-2);
  }

  /* Terminal prompt glyph. */
  .prompt {
    flex-shrink: 0;
    font-family: ui-monospace, 'SF Mono', monospace;
    font-size: var(--font-size-body);
    line-height: 1.5;
    color: color-mix(in srgb, var(--color-accent) 80%, transparent);
    user-select: none;
  }

  .chat-input.drag-over {
    border-color: color-mix(in srgb, var(--color-accent) 60%, transparent);
    box-shadow: var(--shadow-elevation-2);
    background: color-mix(in srgb, var(--color-accent) 6%, var(--color-bg2));
  }

  .input-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  /* Dragged-in context chips. */
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    max-width: 220px;
    padding: var(--space-0-5) var(--space-1) var(--space-0-5) var(--space-2);
    border-radius: var(--radius-full);
    font-size: var(--font-size-caption);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-accent) 30%, transparent);
    color: var(--color-foreground);
  }
  .chip-ic {
    flex-shrink: 0;
    font-size: var(--font-size-caption);
    line-height: 1;
  }
  .chip-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  :global(.chip-x) {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    width: 15px;
    height: 15px;
    border: none;
    border-radius: var(--radius-full);
    background: transparent;
    color: color-mix(in srgb, var(--color-foreground) 55%, transparent);
    cursor: pointer;
  }
  :global(.chip-x):hover {
    background: color-mix(in srgb, var(--color-foreground) 12%, transparent);
    color: var(--color-foreground);
  }

  .drop-hint {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-xl);
    font-size: var(--font-size-body);
    font-weight: 500;
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
    pointer-events: none;
  }

  /* Committed reference pills sit inline in the input row, before the textarea. */
  .ref-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    max-width: 180px;
    padding: var(--space-0-5) var(--space-0-5) var(--space-0-5) var(--space-2);
    border-radius: var(--radius-full);
    font-size: var(--font-size-caption);
    line-height: 1;
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-accent) 32%, transparent);
    color: var(--color-foreground);
  }
  .ref-ic {
    flex-shrink: 0;
    font-size: var(--font-size-caption);
    line-height: 1;
  }
  .ref-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    color: var(--color-link);
  }
  textarea {
    flex: 1;
    min-width: 120px;
    min-height: 21px;
    max-height: 96px;
    resize: none;
    background: transparent;
    border: none;
    color: color-mix(in srgb, var(--color-foreground) 92%, transparent);
    font-size: var(--font-size-body);
    line-height: 1.5;
    font-family: inherit;
    outline: none;
    padding: 0;
  }

  /* Same caps as the scripted autoGrow: 52 px blurred, 96 px focused. */
  @supports (field-sizing: content) {
    textarea {
      field-sizing: content;
      max-height: 52px;
    }
    .chat-input.focused textarea {
      max-height: 96px;
    }
  }

  textarea::placeholder {
    color: color-mix(in srgb, var(--color-foreground) 35%, transparent);
  }

  .input-row :global(.stop) {
    flex-shrink: 0;
  }
  .kbd {
    font-size: var(--font-size-telemetry);
    color: color-mix(in srgb, var(--color-foreground) 30%, transparent);
    padding: var(--space-0-5) var(--space-1);
    border: 1px solid color-mix(in srgb, var(--color-foreground) 10%, transparent);
    border-radius: var(--radius-sm);
    font-family: ui-monospace, monospace;
  }

  /* Suggestion popover — docks just above the input box. */
  .suggest {
    position: absolute;
    left: 0;
    right: 0;
    bottom: calc(100% + 6px);
    max-height: 240px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: var(--space-1);
    border: 1px solid color-mix(in srgb, var(--color-foreground) 12%, transparent);
    border-radius: var(--radius-xl);
    background: var(--color-bg2);
    box-shadow: var(--shadow-overlay);
    z-index: var(--layer-popover);
    scrollbar-width: thin;
  }
  :global(.sg-item) {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border: none;
    border-radius: var(--radius-md);
    background: transparent;
    color: color-mix(in srgb, var(--color-foreground) 82%, transparent);
    cursor: pointer;
    text-align: left;
    width: 100%;
  }
  /* Button renders children in an inner `inline-flex justify-center` span, so the
	   row content centers (short rows like "blucli" sit indented). Left-justify the
	   inner span and let it fill the button width. */
  :global(.sg-item > span) {
    width: 100%;
    justify-content: flex-start;
  }
  :global(.sg-item.active) {
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
    color: var(--color-foreground);
  }
  .sg-ic {
    flex-shrink: 0;
    font-size: var(--font-size-body);
    line-height: 1;
    width: 16px;
    text-align: center;
  }
  .sg-label {
    flex-shrink: 0;
    font-size: var(--font-size-body);
  }
  .sg-detail {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
    font-size: var(--font-size-caption);
    font-family: ui-monospace, monospace;
    color: color-mix(in srgb, var(--color-foreground) 40%, transparent);
  }
</style>
