<script lang="ts">
  import { onMount } from 'svelte';
  import DryRunPanel from '$lib/components/builder/DryRunPanel.svelte';
  import CrmHygiene from '$lib/components/crm/CrmHygiene.svelte';
  import PinboardOverlay from '$lib/components/workshop/PinboardOverlay.svelte';
  import TaskPromptDialog from '$lib/components/workshop/_workshop-canvas/TaskPromptDialog.svelte';
  import PipelineSidebar from '$lib/components/agents/_agent-prompt-simulator/PipelineSidebar.svelte';
  import ContactChat from '$lib/components/crm/ContactChat.svelte';
  import { seedPluginNav } from '$lib/state/plugin-nav.svelte';
  let { mode }: { mode: string } = $props();
  let value = $state('');
  const record = (kind: string) => window.__deeperEvents.push({ kind });

  onMount(() => {
    if (mode === 'contact') {
      // The standalone contact host needs the synthetic On state normally set by the Hub layout.
      seedPluginNav(
        { orgId: 'fixture-org', buildChannel: 'dev', gatewayId: 'fixture-gateway' },
        [],
        { crmView: true, simulation: false },
      );
    }
  });
</script>

{#if mode === 'dry-run'}<DryRunPanel />
{:else if mode === 'hygiene'}<CrmHygiene
    fixes={[]}
    groups={[]}
    blanks={[{ id: 'fixture-contact', name: null, messages: 0 }]}
  />
{:else if mode.startsWith('pinboard')}<PinboardOverlay
    elementId="fixture-board"
    onClose={() => record('close')}
  />
{:else if mode === 'task'}<TaskPromptDialog
    mode="assign"
    agentName="Synthetic agent"
    {value}
    onValueChange={(v) => (value = v)}
    onSubmit={() => record('task')}
    onCancel={() => record('close')}
  />
{:else if mode === 'pipeline'}<PipelineSidebar
    groupMode="none"
    sortMode="order"
    viewContext="simulate"
    hasSections={false}
    selectedSectionId={null}
    layerMeta={{}}
    sections={[]}
    classicSteps={[]}
    activeStep={0}
    stepStatus={{}}
    bind:testPrompt={value}
    testing={false}
    loading={false}
    disabledIds={new Set()}
    totalCount={0}
    onSelectSection={() => {}}
    onSelectStep={() => {}}
    onToggleSection={() => {}}
    onRunTest={() => record('pipeline')}
    onRefresh={() => {}}
  />
{:else if mode === 'contact'}<div style="height:400px;display:flex">
    <ContactChat rows={[]} contactId="fixture-contact" channel="whatsapp" />
  </div>{/if}
