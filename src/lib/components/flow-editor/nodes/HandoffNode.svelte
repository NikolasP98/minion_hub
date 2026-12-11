<script lang="ts">
  import { iconSizes, Button } from '$lib/components/ui';
  import { Handle, Position } from '@xyflow/svelte';
  import type { NodeProps } from '@xyflow/svelte';
  import type { HandoffNodeData } from '$lib/state/features/flow-editor.svelte';
  import {
    canEditFlowGraph,
    openNodeContextMenu,
    openNodeConfig,
  } from '$lib/state/features/flow-editor.svelte';
  import { Headset, Settings2 } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';

  let { data, id }: NodeProps & { data: HandoffNodeData } = $props();
  const count = $derived(Array.isArray(data.destinations) ? data.destinations.length : 0);
</script>

<Handle
  type="target"
  position={Position.Left}
  id="in"
  class="!w-3 !h-3 !border-2 !border-[var(--color-danger-border)] !bg-[var(--color-danger-surface)]"
/>

<div
  class="relative bg-bg2 border rounded-xl px-4 py-3 min-w-48 max-w-60 shadow-lg select-none border-border hover:border-border/80"
  oncontextmenu={(e) => openNodeContextMenu(e, id)}
  ondblclick={() => openNodeConfig(id)}
  role="presentation"
>
  <div class="flex items-center gap-2 mb-1">
    <div
      class="w-6 h-6 rounded-md bg-[var(--color-danger-surface)] flex items-center justify-center shrink-0"
    >
      <Headset size={iconSizes.xs} class="text-[var(--color-danger-fg)]" />
    </div>
    <span class="text-xs font-semibold text-foreground truncate flex-1"
      >{data.label || m.flownode_humanHandoff()}</span
    >
    <Button
      variant="ghost"
      class="shrink-0 text-muted/60 hover:text-foreground transition-colors"
      title={canEditFlowGraph() ? m.flownode_configureHandoff() : m.flow_inspectNode()}
      aria-label={canEditFlowGraph() ? m.flownode_configureHandoff() : m.flow_inspectNode()}
      onclick={(e) => {
        e.stopPropagation();
        openNodeConfig(id);
      }}
    >
      <Settings2 size={iconSizes.xs} />
    </Button>
  </div>
  <div class="text-[length:var(--font-size-telemetry)] text-muted/70">
    {data.priority ? `${data.priority} · ` : ''}{count}
    {m.flownode_owner({ count })} · {m.flownode_relayUntilEnd()}
  </div>
</div>
