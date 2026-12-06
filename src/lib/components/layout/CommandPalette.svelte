<script lang="ts">
  import { iconSizes, Kbd } from '$lib/components/ui';
  import Dialog from '$lib/components/ui/foundations/Dialog.svelte';
  import { tick } from 'svelte';
  import { createHotkey } from '$lib/hotkeys';
  import {
    palette,
    togglePalette,
    closePalette,
    getFilteredCommands,
    runRecordSearch,
  } from '$lib/state/ui/command-palette.svelte';
  import {
    Search,
    Home,
    User,
    Users,
    BookOpen,
    Store,
    Activity,
    MessagesSquare,
    Settings,
    Wrench,
    GitBranch,
    Plus,
    Bot,
    LayoutDashboard,
    Inbox,
    CheckCircle2,
    Target,
    FolderKanban,
    Wand2,
    Paintbrush,
    Bell,
    Megaphone,
    Cloud,
  } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';

  // The input is a combobox that controls the result list and names the active option.
  const uid = $props.id();
  const listId = `${uid}-results`;
  const optionId = (index: number) => `${listId}-${index}`;

  // Flows/permission gating is handled inside getFilteredCommands (sourced
  // from the canonical route registry $lib/nav/routes).
  const groups = $derived(getFilteredCommands());

  // Flat list for keyboard nav
  const flatCommands = $derived(groups.flatMap((g) => g.commands));

  const iconMap: Record<string, typeof Home> = {
    home: Home,
    user: User,
    users: Users,
    'book-open': BookOpen,
    store: Store,
    activity: Activity,
    'messages-square': MessagesSquare,
    settings: Settings,
    wrench: Wrench,
    'git-branch': GitBranch,
    plus: Plus,
    bot: Bot,
    'layout-dashboard': LayoutDashboard,
    inbox: Inbox,
    check: CheckCircle2,
    target: Target,
    folder: FolderKanban,
    wand: Wand2,
    paintbrush: Paintbrush,
    bell: Bell,
    megaphone: Megaphone,
    cloud: Cloud,
  };

  // Global: open/close the palette (fires anywhere, including inside inputs).
  createHotkey('Mod+K', () => togglePalette(), {
    meta: { name: m.shortcuts_commandPaletteName(), description: m.shortcuts_commandPaletteDesc() },
  });

  // View-scoped: list navigation, live only while the palette is open. The search input is
  // focused, so arrows/Enter set ignoreInputs:false to fire there. Escape belongs to the dialog.
  createHotkey(
    'ArrowDown',
    () => {
      palette.selectedIndex = Math.min(palette.selectedIndex + 1, flatCommands.length - 1);
      scrollToSelected();
    },
    () => ({ enabled: palette.open, ignoreInputs: false }),
  );
  createHotkey(
    'ArrowUp',
    () => {
      palette.selectedIndex = Math.max(palette.selectedIndex - 1, 0);
      scrollToSelected();
    },
    () => ({ enabled: palette.open, ignoreInputs: false }),
  );
  createHotkey(
    'Enter',
    (event) => {
      // Safari can deliver compositionend before the confirming Enter keydown;
      // its legacy process-key code still identifies that IME confirmation.
      if (event.isComposing || event.keyCode === 229) return;
      const cmd = flatCommands[palette.selectedIndex];
      if (cmd) {
        cmd.action();
        closePalette();
      }
    },
    () => ({ enabled: palette.open, ignoreInputs: false }),
  );

  function scrollToSelected() {
    tick().then(() => {
      const el = document.querySelector(`[data-cmd-index="${palette.selectedIndex}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  function selectCommand(idx: number) {
    const cmd = flatCommands[idx];
    if (cmd) {
      cmd.action();
      closePalette();
    }
  }

  // Reset selection + run debounced live record search on query change.
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const q = palette.query;
    palette.selectedIndex = 0;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runRecordSearch(q), 150);
  });
</script>

<!-- A modal dialog (shared Dialog, `bare`: this panel is the surface): the page behind is
     inert, Escape and the backdrop close it, and focus returns to where it was. -->
<Dialog
  bind:open={palette.open}
  presentation="bare"
  align="top"
  title={m.shortcuts_commandPaletteName()}
  hideClose
  guardDismiss={false}
  initialFocus="[data-palette-input]"
  onclose={closePalette}
>
  <!-- Palette container -->
  <div
    class="w-full max-h-[calc(100dvh-30dvh-env(safe-area-inset-bottom,0px))] bg-bg2 border border-border rounded-xl shadow-[var(--shadow-overlay,var(--shadow-xl,var(--shadow-lg)))] overflow-hidden"
    style="animation: palette-in 150ms ease-out"
  >
    <!-- Search input -->
    <div class="flex items-center gap-3 px-4 py-3 border-b border-border">
      <Search size={iconSizes.md} class="text-muted shrink-0" />
      <input
        data-palette-input
        bind:value={palette.query}
        type="text"
        role="combobox"
        aria-label={m.command_searchPlaceholder()}
        aria-expanded={flatCommands.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={flatCommands.length ? optionId(palette.selectedIndex) : undefined}
        class="flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
        placeholder={m.command_searchPlaceholder()}
        autocomplete="off"
        spellcheck="false"
      />
      <Kbd
        presentation="bare"
        class="hidden sm:inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-bg3 border border-border text-[length:var(--font-size-telemetry)] font-mono text-muted"
      >
        Esc
      </Kbd>
    </div>

    <!-- Results -->
    {#if flatCommands.length === 0}
      <!-- Not an empty listbox (a listbox must own options): a status the screen reader reads. -->
      <div class="py-2">
        <div class="px-4 py-8 text-center text-sm text-muted" role="status">
          {m.command_noResults()}
        </div>
      </div>
    {:else}
      {@const flatIdx = { value: 0 }}
      <div
        id={listId}
        class="max-h-72 overflow-y-auto py-2"
        role="listbox"
        aria-label={m.command_searchPlaceholder()}
      >
        {#each groups as group}
          <div class="px-3 pt-2 pb-1">
            <span
              class="text-[length:var(--font-size-telemetry)] font-semibold uppercase tracking-wider text-muted-strong"
            >
              {group.category}
            </span>
          </div>
          {#each group.commands as cmd}
            {@const currentIdx = flatIdx.value++}
            {@const isSelected = palette.selectedIndex === currentIdx}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
              class="mx-2 px-3 py-2 rounded-lg flex items-center gap-3 cursor-pointer transition-colors duration-[var(--duration-instant)] {isSelected
                ? 'bg-accent/12 text-foreground'
                : 'text-muted hover:bg-bg3 hover:text-foreground'}"
              id={optionId(currentIdx)}
              data-cmd-index={currentIdx}
              onmouseenter={() => {
                palette.selectedIndex = currentIdx;
              }}
              onclick={() => selectCommand(currentIdx)}
              role="option"
              tabindex={-1}
              aria-selected={isSelected}
            >
              {#if cmd.icon && cmd.icon.length <= 2}
                <!-- Emoji icon (from agent) -->
                <span class="text-sm w-5 text-center shrink-0">{cmd.icon}</span>
              {:else if cmd.icon && iconMap[cmd.icon]}
                {@const Icon = iconMap[cmd.icon]}
                <Icon size={iconSizes.md} class="shrink-0 {isSelected ? 'text-link' : ''}" />
              {:else}
                <Bot size={iconSizes.md} class="shrink-0 {isSelected ? 'text-link' : ''}" />
              {/if}
              <span class="text-sm flex-1 truncate">{cmd.label}</span>
              {#if cmd.category === 'page'}
                <span
                  class="text-[length:var(--font-size-telemetry)] text-muted-foreground font-mono shrink-0"
                  >{m.command_pageTag()}</span
                >
              {/if}
            </div>
          {/each}
        {/each}
      </div>
    {/if}

    <!-- Footer hint -->
    <div
      class="px-4 py-2 border-t border-border flex items-center gap-4 text-[length:var(--font-size-telemetry)] text-muted-foreground"
    >
      <span class="flex items-center gap-1">
        <Kbd presentation="bare" class="px-1 py-0.5 rounded bg-bg3 border border-border font-mono"
          >&uarr;&darr;</Kbd
        >
        {m.command_hintNavigate()}
      </span>
      <span class="flex items-center gap-1">
        <Kbd presentation="bare" class="px-1 py-0.5 rounded bg-bg3 border border-border font-mono"
          >&crarr;</Kbd
        >
        {m.command_hintSelect()}
      </span>
      <span class="flex items-center gap-1">
        <Kbd presentation="bare" class="px-1 py-0.5 rounded bg-bg3 border border-border font-mono"
          >esc</Kbd
        >
        {m.command_hintClose()}
      </span>
    </div>
  </div>
</Dialog>

<style>
  @keyframes palette-in {
    from {
      opacity: 0;
      transform: translateY(-8px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
</style>
