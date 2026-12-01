<script lang="ts">
  import { Button } from '$lib/components/ui';
  import Modal from '$lib/components/ui/Modal.svelte';
  import Dropdown from '$lib/components/ui/Dropdown.svelte';
  import Popover from '$lib/components/ui/Popover.svelte';
  import Tooltip from '$lib/components/ui/Tooltip.svelte';
  import CommandPalette from '$lib/components/layout/CommandPalette.svelte';
  import CustomerQuickAdd from '$lib/components/pos/CustomerQuickAdd.svelte';
  import WeekStrip from '$lib/components/scheduling/WeekStrip.svelte';
  import Sheet from '$lib/components/ui/foundations/Sheet.svelte';
  import Dialog from '$lib/components/ui/foundations/Dialog.svelte';
  import { acquireDialogScrollLock } from '$lib/components/ui/foundations/dialog-scroll-lock';
  import { assistant } from '$lib/state/features/assistant.svelte';
  import Chart from '$lib/components/charts/Chart.svelte';
  import FloatingAssistant from '$lib/components/layout/FloatingAssistant.svelte';
  import DataTable from '$lib/components/data-table/DataTable.svelte';
  import { AppViewport } from '$lib/components/ui/foundations';
  import { togglePalette } from '$lib/state/ui/command-palette.svelte';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { voiceCall } from './voice-call.svelte';
  const mode = new URLSearchParams(location.search).get('mode') ?? 'overlays';
  let open = $state(false);
  let sheet = $state(false);
  let authority = $state(false);
  let date = $state('2026-09-07');
  let lock: (() => void) | undefined;
  window.__fixture = {
    setOpen: (value) => {
      open = value;
      sheet = value;
    },
    authority: (value) => {
      authority = value;
    },
    assistant: (value) => {
      assistant.open = value;
    },
    connected: (value) => {
      conn.connected = value;
    },
    call: (value) => {
      voiceCall.active = value;
    },
    lock: () => {
      lock = acquireDialogScrollLock();
    },
    unlock: () => {
      lock?.();
      lock = undefined;
    },
  };
  conn.connected = false;
  const items = [
    { value: 'one', label: 'Open record' },
    { value: 'two', label: 'Duplicate record' },
    { value: 'disabled', label: 'Unavailable', disabled: true },
    { value: 'three', label: 'Archive record' },
  ];
  window.__auditEvents = [];
</script>

<AppViewport density="compact">
  <main style="padding:var(--space-4); min-width:0; width:100%; overflow:auto">
    <h1 class="t-heading">Hub actual components · synthetic audit fixture</h1>
    <p class="t-body">
      Credential-free fixture. All network responses are synthetic. No production writes.
    </p>
    <Button id="outside">Outside action</Button>
    {#if mode === 'calendar'}
      <div class="calendar-host">
        <WeekStrip
          {date}
          today="2026-09-07"
          onday={(value) => {
            date = value;
            window.__auditEvents.push(value);
          }}
          onweek={(value) => window.__auditEvents.push(value)}
        />
      </div>
    {:else if mode === 'sheet'}
      <Button id="open-sheet" onclick={() => (sheet = true)}>Open sheet</Button>
      <Sheet bind:open={sheet} title="Synthetic sheet" guardDismiss={false}
        ><Button>Sheet action</Button></Sheet
      >
    {:else if mode === 'overlays'}
      <div style="display:flex;gap:var(--space-4);flex-wrap:wrap;margin-block:var(--space-4)">
        <Button id="open-modal" onclick={() => (open = true)}>Open modal</Button>
        <Button id="open-palette" onclick={() => togglePalette()}>Open command palette</Button>
        <Dropdown {items} onSelect={(v) => window.__auditEvents.push(v)}
          >{#snippet trigger()}Actions{/snippet}</Dropdown
        >
        <Popover label="Open popover"
          >{#snippet trigger()}Open popover{/snippet}
          <p>Supplemental content</p>
          <Button>Popover action</Button></Popover
        >
        <Tooltip label="Keyboard and pointer hint"><Button>Tooltip trigger</Button></Tooltip>
      </div>
      <Modal bind:open guardDismiss={false} title="Edit synthetic record"
        ><label for="draft">Record name</label><input id="draft" class="t-body" /><Dropdown {items}
          >{#snippet trigger()}Nested actions{/snippet}</Dropdown
        ><Button onclick={() => (open = false)}>Cancel</Button></Modal
      >
      <CommandPalette />
    {:else if mode === 'forms'}
      <CustomerQuickAdd
        oncreated={(x) => window.__auditEvents.push(x)}
        oncancel={() => window.__auditEvents.push('cancel')}
      />
    {:else if mode === 'chart'}
      <Chart
        ariaLabel="Synthetic bookings by weekday"
        options={{
          xAxis: { type: 'category', data: ['Monday', 'Tuesday', 'Wednesday'] },
          yAxis: { type: 'value' },
          series: [{ type: 'bar', name: 'Bookings', data: [12, 8, 18] }],
        }}
      />
    {:else if mode === 'assistant'}
      <Button id="authority" onclick={() => (authority = true)}>Authority</Button>
      <Dialog
        bind:open={authority}
        class="authority-change-dialog"
        title="Confirm authority"
        guardDismiss={false}><Button>Keep authority</Button></Dialog
      >
      <FloatingAssistant />
    {:else if mode === 'table'}
      <div style="height:650px;display:flex;flex-direction:column;min-height:0">
        <DataTable
          ariaLabel="Synthetic 2000 row table"
          data={Array.from({ length: 2000 }, (_, i) => ({
            id: String(i),
            name: `Synthetic record ${i}`,
            amount: 2000 - i,
          }))}
          columns={[
            { key: 'name', label: 'Name' },
            { key: 'amount', label: 'Amount' },
          ]}
          getRowId={(r) => r.id}
          getRowLabel={(r) => r.name}
          interactionMode="grid"
          searchable
        />
      </div>
    {/if}
  </main>
</AppViewport>

<style>
  .calendar-host {
    margin-inline: calc(-1 * var(--space-4));
    min-width: 0;
  }
</style>
