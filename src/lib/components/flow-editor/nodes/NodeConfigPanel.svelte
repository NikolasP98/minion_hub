<script lang="ts">
  import { channelShown } from '$lib/state/whatsapp-switch.svelte';
  import { iconSizes, Button, NumberInput, Select } from '$lib/components/ui';
  import {
    flowEditorState,
    canEditFlow,
    descriptorForNode,
    updateNodeConfig,
    closeNodeConfig,
  } from '$lib/state/features/flow-editor.svelte';
  import * as m from '$lib/paraglide/messages';
  import type { DestinationListValue, BranchConfig } from '$lib/state/features/flow-editor.svelte';
  import { X, Settings2 } from 'lucide-svelte';
  import ChannelNodeConfig from './ChannelNodeConfig.svelte';
  import HandoffNodeConfig from './HandoffNodeConfig.svelte';
  import ReactionNodeConfig from './ReactionNodeConfig.svelte';
  import SubflowNodeConfig from './SubflowNodeConfig.svelte';
  import DatabaseNodeConfig from './DatabaseNodeConfig.svelte';
  import FileWriteNodeConfig from './FileWriteNodeConfig.svelte';
  import ScheduleNodeConfig from './ScheduleNodeConfig.svelte';
  import TriggerNodeConfig from './TriggerNodeConfig.svelte';
  import DestinationListField from './DestinationListField.svelte';
  import BranchEditorField from './BranchEditorField.svelte';
  import { conn } from '$lib/state/gateway';
  import { channelPlugins, ensureChannelPlugins } from '$lib/state/features/channel-sources.svelte';

  // Shared channel list for `type: 'channel'` plugin config fields.
  const channels = $derived(channelPlugins());
  $effect(() => {
    if (conn.connected) void ensureChannelPlugins();
  });

  // The node currently being configured + its plugin-declared field defs.
  const node = $derived(flowEditorState.nodes.find((n) => n.id === flowEditorState.configNodeId));
  const isChannel = $derived(node?.type === 'channel');
  const isHandoff = $derived(node?.type === 'handoff');
  const isReaction = $derived(node?.type === 'reaction');
  const isSubflow = $derived(node?.type === 'subflow');
  const isDatabase = $derived(node?.type === 'database');
  const isFileWrite = $derived(node?.type === 'fileWrite');
  const isSchedule = $derived(node?.type === 'schedule');
  const isTrigger = $derived(node?.type === 'trigger');
  const descriptor = $derived(descriptorForNode(node));
  const fields = $derived(descriptor?.config ?? []);
  const config = $derived(
    ((node?.data as { config?: Record<string, unknown> })?.config ?? {}) as Record<string, unknown>,
  );
  const nodeLabel = $derived(
    isTrigger
      ? m.flowcfg_channelTrigger()
      : ((node?.data as { label?: string })?.label ?? descriptor?.label ?? m.flowcfg_node()),
  );
  const subtitle = $derived(
    isChannel
      ? m.flowcfg_subtitleChannel()
      : isHandoff
        ? m.flowcfg_subtitleHandoff()
        : isReaction
          ? m.flowcfg_subtitleReaction()
          : isSubflow
            ? m.flowcfg_subtitleSubflow()
            : isDatabase
              ? m.flowcfg_subtitleDatabase()
              : isFileWrite
                ? m.flowcfg_subtitleFileWrite()
                : isSchedule
                  ? m.flowcfg_subtitleSchedule()
                  : isTrigger
                    ? m.flowcfg_subtitleTrigger()
                    : `${descriptor?.pluginId} · ${m.flowcfg_configure()}`,
  );

  function set(key: string, value: unknown) {
    if (node) updateNodeConfig(node.id, key, value);
  }

  /** Stored value, falling back to the field's declared default for display. */
  function disp(field: { key: string; default?: string | number | boolean }): string {
    const v = config[field.key] ?? field.default;
    return v === undefined || v === null ? '' : String(v);
  }
</script>

{#if node && (isChannel || isHandoff || isReaction || isSubflow || isDatabase || isFileWrite || isSchedule || isTrigger || fields.length > 0)}
  <!-- An inspector for the selected node, inside the canvas (the page stays usable, Escape on
       the canvas closes it): a named complementary region, like the skill editor's side panels. -->
  <aside
    class="absolute top-3 right-3 z-[var(--layer-dropdown)] {isChannel || isHandoff || isTrigger
      ? 'w-80'
      : 'w-72'} max-h-[calc(100%-1.5rem)] overflow-y-auto bg-bg2 border border-border rounded-xl shadow-xl flex flex-col"
    aria-label={canEditFlow() ? m.flowcfg_nodeConfig() : m.flow_inspectNode()}
  >
    <div class="flex items-center justify-between px-3 py-2.5 border-b border-border shrink-0">
      <div class="flex items-center gap-2 min-w-0">
        <Settings2 size={iconSizes.sm} class="text-link shrink-0" />
        <div class="min-w-0">
          <div class="text-xs font-semibold text-foreground truncate">{nodeLabel}</div>
          <div class="text-[length:var(--font-size-telemetry)] text-muted truncate">{subtitle}</div>
        </div>
      </div>
      <Button
        variant="ghost"
        onclick={closeNodeConfig}
        class="p-1 rounded text-muted hover:text-foreground hover:bg-bg3 transition-colors shrink-0"
        title={m.common_close()}
        aria-label={m.common_close()}
      >
        <X size={iconSizes.sm} />
      </Button>
    </div>

    <fieldset class="contents" disabled={!canEditFlow()}>
      {#if isChannel}
        <ChannelNodeConfig nodeId={node.id} />
      {:else if isHandoff}
        {#key node.id}
          <HandoffNodeConfig nodeId={node.id} />
        {/key}
      {:else if isReaction}
        <ReactionNodeConfig nodeId={node.id} />
      {:else if isSubflow}
        {#key node.id}
          <SubflowNodeConfig nodeId={node.id} />
        {/key}
      {:else if isDatabase}
        {#key node.id}
          <DatabaseNodeConfig nodeId={node.id} />
        {/key}
      {:else if isFileWrite}
        <FileWriteNodeConfig nodeId={node.id} />
      {:else if isSchedule}
        <ScheduleNodeConfig nodeId={node.id} />
      {:else if isTrigger}
        <TriggerNodeConfig nodeId={node.id} />
      {:else}
        <div class="px-3 py-3 flex flex-col gap-3">
          {#each fields as field (field.key)}
            <div class="flex flex-col gap-1">
              {#if field.type === 'boolean'}
                <label class="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    class="w-3.5 h-3.5 accent-accent"
                    checked={config[field.key] === true}
                    onchange={(e) => set(field.key, (e.target as HTMLInputElement).checked)}
                  />
                  <span class="text-xs font-medium text-foreground">{field.label}</span>
                </label>
              {:else if field.type === 'destination-list'}
                <span class="text-[length:var(--font-size-caption)] font-medium text-foreground"
                  >{field.label}</span
                >
                <DestinationListField
                  value={(config[field.key] as DestinationListValue) ?? { destinations: [] }}
                  onChange={(v) => set(field.key, v)}
                />
                {#if field.description}
                  <p class="text-[length:var(--font-size-telemetry)] text-muted leading-snug">
                    {field.description}
                  </p>
                {/if}
              {:else if field.type === 'branch-editor'}
                <span class="text-[length:var(--font-size-caption)] font-medium text-foreground"
                  >{field.label}</span
                >
                <BranchEditorField
                  value={(config[field.key] as BranchConfig) ?? { mode: 'rule', branches: [] }}
                  onChange={(v) => set(field.key, v)}
                />
                {#if field.description}
                  <p class="text-[length:var(--font-size-telemetry)] text-muted leading-snug">
                    {field.description}
                  </p>
                {/if}
              {:else}
                <label
                  id="cfg-{field.key}-label"
                  for="cfg-{field.key}"
                  class="text-[length:var(--font-size-caption)] font-medium text-foreground"
                  >{field.label}</label
                >
                {#if field.type === 'select'}
                  <Select
                    labelledBy="cfg-{field.key}-label"
                    size="sm"
                    id="cfg-{field.key}"
                    class="text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground"
                    fieldClass="w-full"
                    value={disp(field)}
                    onchange={(next) => set(field.key, String(next))}
                  >
                    {#each field.options ?? [] as opt (opt.value)}
                      <option value={opt.value}>{opt.label}</option>
                    {/each}
                  </Select>
                {:else if field.type === 'textarea'}
                  <textarea
                    id="cfg-{field.key}"
                    class="w-full text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground resize-y min-h-16 font-mono"
                    placeholder={field.placeholder}
                    value={disp(field)}
                    oninput={(e) => set(field.key, (e.target as HTMLTextAreaElement).value)}
                  ></textarea>
                {:else if field.type === 'number'}
                  <NumberInput
                    presentation="bare"
                    id="cfg-{field.key}"
                    labelledBy="cfg-{field.key}-label"
                    class="w-full text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground"
                    placeholder={field.placeholder}
                    binding="controlled"
                    nativeValue={disp(field)}
                    oninput={(e) => {
                      const v = (e.target as HTMLInputElement).value;
                      set(field.key, v === '' ? undefined : Number(v));
                    }}
                  />
                {:else if field.type === 'channel'}
                  <Select
                    labelledBy="cfg-{field.key}-label"
                    size="sm"
                    id="cfg-{field.key}"
                    class="text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground capitalize"
                    fieldClass="w-full"
                    value={disp(field)}
                    onchange={(next) => set(field.key, String(next))}
                  >
                    <option value="">{m.flowcfg_selectChannel()}</option>
                    {#each channels as c (c.id)}
                      <option value={c.id}>{c.label}</option>
                    {/each}
                    {#if disp(field) && channelShown(disp(field)) && !channels.some((c) => c.id === disp(field))}
                      <option value={disp(field)}>{disp(field)}</option>
                    {/if}
                  </Select>
                {:else}
                  <input
                    id="cfg-{field.key}"
                    type="text"
                    class="w-full text-xs bg-bg3 border border-border rounded px-2 py-1 text-foreground"
                    placeholder={field.placeholder}
                    value={disp(field)}
                    oninput={(e) => set(field.key, (e.target as HTMLInputElement).value)}
                  />
                {/if}
              {/if}
              {#if field.description}
                <p class="text-[length:var(--font-size-telemetry)] text-muted leading-snug">
                  {field.description}
                </p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </fieldset>
  </aside>
{/if}
