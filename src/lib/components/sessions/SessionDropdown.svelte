<script lang="ts">
  import { sessionShown } from '$lib/state/whatsapp-switch.svelte';
  import { Button } from '$lib/components/ui';
  import { gw } from '$lib/state/gateway/gateway-data.svelte';
  import { ui } from '$lib/state/ui/ui.svelte';
  import type { Session } from '@minion-stack/shared';
  import * as combobox from '@zag-js/combobox';
  import { useMachine, normalizeProps } from '@zag-js/svelte';

  let { agentId, serverId }: { agentId: string; serverId: string | null } = $props();

  // ── Session item type for the combobox collection ───────────────────────
  type SessionItem = {
    sessionKey: string;
    displayName: string;
    relTime: string;
    statusColor: string;
    status: string | undefined;
  };

  // ── Helpers ─────────────────────────────────────────────────────────────
  function formatSessionKey(sk?: string): string {
    if (!sk) return '—';
    // Strip "agent:agentId:" prefix to get the meaningful tail
    const agentMatch = sk.match(/^agent:[^:]+:(.+)$/);
    const rest = agentMatch ? agentMatch[1] : sk;
    // workshop:conv:agent1:agent2  →  "agent1 ↔ agent2"
    const wconv = rest.match(/^workshop:conv:([^:]+):([^:]+)$/);
    if (wconv) return `${wconv[1]} ↔ ${wconv[2]}`;
    // whatsapp:direct:+N or whatsapp:dm:+N  →  "WA +N"
    const wa = rest.match(/^whatsapp:(?:direct|dm):(.+)$/);
    if (wa) return `WA ${wa[1]}`;
    // cron:UUID  →  "Scheduled"
    if (rest.startsWith('cron:')) return 'Scheduled';
    // heartbeat, main, or any simple key — show as-is
    if (!rest.includes(':')) return rest;
    // Legacy non-agent whatsapp keys
    const waLegacy = sk.match(/^whatsapp:g-agent-[^-]+-whatsapp-direct-(\+?\d+)$/);
    if (waLegacy) return `WA ${waLegacy[1]}`;
    if (sk.startsWith('whatsapp:')) return `WA ${sk.split(':').slice(-1)[0]}`;
    // Fallback: last two colon-segments
    const parts = rest.split(':');
    const tail = parts.slice(-2).join(':');
    return tail.length > 28 ? tail.slice(0, 28) + '…' : tail;
  }

  function relativeTime(ts?: number): string {
    if (!ts) return '';
    const diffMs = Date.now() - ts;
    if (diffMs < 0) return 'now';
    const seconds = Math.floor(diffMs / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function statusColor(sk: string): string {
    const s = ui.sessionStatus[sk];
    switch (s) {
      case 'running':
        return 'bg-status-running';
      case 'thinking':
        return 'bg-status-thinking';
      case 'idle':
        return 'bg-status-idle';
      case 'aborted':
        return 'bg-status-aborted';
      default:
        return 'bg-muted';
    }
  }

  // ── Main session key ──────────────────────────────────────────────────
  const mainSessionKey = $derived(`agent:${agentId}:main`);
  const isMainSession = $derived(ui.selectedSessionKey === mainSessionKey);

  function backToMain() {
    ui.selectedSessionKey = mainSessionKey;
    api.setValue([mainSessionKey]);
  }

  $effect.pre(() => {
    if (ui.selectedSessionKey && !sessionShown(ui.selectedSessionKey))
      ui.selectedSessionKey = mainSessionKey;
  });

  function handleChevronPointerDown(e: PointerEvent) {
    if (e.pointerType === 'touch') return;
    if (e.button !== 0) return;
    e.preventDefault(); // keep focus on input
  }

  function handleChevronClick() {
    if (!api.open) {
      filterQuery = '';
      api.setInputValue('');
      api.setOpen(true, 'trigger-click');
    } else {
      api.setOpen(false, 'trigger-click');
    }
  }

  // ── Filtered sessions for this agent ────────────────────────────────────
  const agentSessions = $derived(
    gw.sessions.filter((s: Session) => {
      const sk = s.sessionKey ?? '';
      return sk.includes(`agent:${agentId}:`) && sessionShown(sk);
    }),
  );

  // ── Build SessionItem list ──────────────────────────────────────────────
  const sessionItems = $derived<SessionItem[]>(
    agentSessions.map((s: Session) => ({
      sessionKey: s.sessionKey,
      displayName: s.displayName || s.label || formatSessionKey(s.sessionKey),
      relTime: relativeTime(s.updatedAt ?? s.lastActiveAt ?? s.createdAt),
      statusColor: statusColor(s.sessionKey),
      status: ui.sessionStatus[s.sessionKey],
    })),
  );

  // ── Fuzzy filtering ────────────────────────────────────────────────────
  let filterQuery = $state('');

  const filteredItems = $derived<SessionItem[]>(
    filterQuery.trim()
      ? sessionItems.filter((item) => {
          const q = filterQuery.toLowerCase();
          return (
            item.displayName.toLowerCase().includes(q) || item.sessionKey.toLowerCase().includes(q)
          );
        })
      : sessionItems,
  );

  // ── Zag.js combobox ────────────────────────────────────────────────────
  const sessionCollection = $derived(
    combobox.collection({
      items: filteredItems,
      itemToValue: (item: SessionItem) => item.sessionKey,
      itemToString: (item: SessionItem) => item.displayName,
    }),
  );

  import * as m from '$lib/paraglide/messages';

  import { registerLayer } from '$lib/components/ui/floating-layer.svelte';
  const comboboxService = useMachine(combobox.machine, () => ({
    id: 'session-combobox',
    collection: sessionCollection,
    placeholder: m.sessions_searchPlaceholder(),
    selectionBehavior: 'replace' as const,
    openOnClick: true,
    openOnChange: true,
    positioning: { placement: 'bottom-start' as const },
    onInputValueChange({ inputValue }: { inputValue: string }) {
      filterQuery = inputValue;
    },
    onValueChange({ value }: { value: string[] }) {
      const sk = value[0] ?? null;
      ui.selectedSessionKey = sk;
    },
    onOpenChange({ open, value }: { open: boolean; value: string[] }) {
      if (!open) {
        const currentVal = value[0] ?? null;
        if (currentVal) {
          const item = sessionItems.find((i) => i.sessionKey === currentVal);
          if (item) {
            queueMicrotask(() => {
              filterQuery = '';
              api.setInputValue(item.displayName);
            });
          }
        } else {
          queueMicrotask(() => {
            filterQuery = '';
            api.setInputValue('');
          });
        }
      }
    },
  }));

  const api = $derived(combobox.connect(comboboxService, normalizeProps));

  // One floating layer at a time (see `floating-layer.svelte.ts`): a raw Zag
  // positioner is always mounted, so registration is gated on `open`.
  let layerEl = $state<HTMLElement | null>(null);
  $effect(() => {
    if (!api.open || !layerEl) return;
    return registerLayer(layerEl);
  });

  // ── Auto-select first session ──────────────────────────────────────────
  $effect(() => {
    if (!ui.selectedSessionKey && agentSessions.length > 0) {
      const first = agentSessions[0].sessionKey ?? null;
      ui.selectedSessionKey = first;
      if (first) {
        api.setValue([first]);
      }
    }
  });

  // ── Sync external selection into combobox ──────────────────────────────
  $effect(() => {
    const sk = ui.selectedSessionKey;
    if (sk && api.value[0] !== sk) {
      api.setValue([sk]);
    }
  });
</script>

<div class="shrink-0 px-5 py-1.5 border-b border-border bg-bg2">
  <div {...api.getRootProps()}>
    <div class="flex items-center gap-2">
      <label
        class="text-xs font-bold uppercase tracking-[0.6px] text-muted-foreground shrink-0"
        {...api.getLabelProps()}>{m.session_label()}</label
      >

      <div
        class="flex flex-1 min-w-0 items-center bg-bg3 border border-border rounded-sm transition-all focus-within:border-focus-ring"
        {...api.getControlProps()}
      >
        <input
          class="flex-1 min-w-0 bg-transparent border-none outline-none text-foreground text-xs font-mono px-1.5 py-1 placeholder:text-muted-foreground"
          {...api.getInputProps()}
        />
        <Button
          variant="ghost"
          size="icon"
          type="button"
          id="combobox:session-combobox:toggle-btn"
          class="!h-auto !w-7 self-stretch shrink-0"
          tabindex={-1}
          aria-label={m.session_toggleList()}
          aria-haspopup="listbox"
          aria-expanded={api.open}
          data-state={api.open ? 'open' : 'closed'}
          onclick={handleChevronClick}
          onpointerdown={handleChevronPointerDown}>▾</Button
        >
      </div>

      <span class="text-xs text-muted-foreground opacity-65 shrink-0">{agentSessions.length}</span>

      {#if !isMainSession}
        <Button variant="outline" size="sm" class="shrink-0 text-xs" onclick={backToMain}
          >{m.session_backToMain()}</Button
        >
      {/if}
    </div>

    <!-- Dropdown positioner (always in DOM, hidden via data-state) -->
    <!-- z-index on the CONTENT: Zag overrides the positioner's z-index with the
         content's computed value (see Popover.svelte). -->
    <div bind:this={layerEl} class="data-[state=closed]:hidden" {...api.getPositionerProps()}>
      <div
        class="relative z-[var(--layer-popover)] bg-bg2 border border-border rounded-md shadow-md overflow-hidden min-w-[200px]"
        {...api.getContentProps()}
      >
        <ul class="list-none m-0 p-1 max-h-[220px] overflow-y-auto" {...api.getListProps()}>
          {#each filteredItems as item (item.sessionKey)}
            <li
              class="group flex items-center gap-1.5 py-1 px-2 rounded-sm text-xs cursor-pointer transition-colors data-[highlighted]:bg-bg3 {item.status ===
              'running'
                ? 'bg-[color-mix(in_srgb,var(--color-status-running)_8%,transparent)] border-l-2 border-l-status-running'
                : item.status === 'thinking'
                  ? 'bg-[color-mix(in_srgb,var(--color-status-thinking)_8%,transparent)] border-l-2 border-l-status-thinking'
                  : ''}"
              {...api.getItemProps({ item })}
            >
              <!-- Status dot -->
              <span class="shrink-0 w-[6px] h-[6px] rounded-full {item.statusColor}"></span>
              <!-- Display name -->
              <span
                class="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-xs group-data-[selected]:text-link group-data-[selected]:font-semibold"
                {...api.getItemTextProps({ item })}>{item.displayName}</span
              >
              <!-- Relative time -->
              {#if item.relTime}
                <span class="text-xs text-muted-foreground shrink-0">{item.relTime}</span>
              {/if}
            </li>
          {/each}
          {#if filteredItems.length === 0}
            <li class="p-2 text-muted-foreground text-xs italic">
              {m.session_noMatchingSessions()}
            </li>
          {/if}
        </ul>
      </div>
    </div>
  </div>
</div>
