<script lang="ts">
  import { Popover } from '$lib/components/ui';

  import * as m from '$lib/paraglide/messages';
  import { StickyNote } from 'lucide-svelte';
  import IconPicker from './IconPicker.svelte';
  import { iconComp } from './note-icons';

  let {
    icon = '',
    onpick,
    size = 16,
  }: { icon?: string; onpick: (value: string) => void; size?: number } = $props();

  let open = $state(false);

  const LucideComp = $derived(icon.startsWith('lucide:') ? iconComp(icon.slice(7)) : null);
  const isEmoji = $derived(!!icon && !icon.startsWith('lucide:'));

  function choose(value: string) {
    onpick(value);
  }
</script>

<!-- The shared Popover owns outside click, Escape and focus return; the panel is named by the trigger. -->
<Popover bind:open label={m.noteIconButton_chooseIcon()} bare>
  {#snippet trigger()}
    <span class="ni-btn" title={m.noteIconButton_chooseIcon()}>
      {#if isEmoji}
        <span class="ni-emoji" style:font-size="{size}px">{icon}</span>
      {:else if LucideComp}
        <LucideComp {size} />
      {:else}
        <StickyNote {size} />
      {/if}
    </span>
  {/snippet}
  {#if open}
    <IconPicker current={icon} onpick={choose} onclose={() => (open = false)} />
  {/if}
</Popover>

<style>
  .ni-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-1);
    border-radius: var(--radius-lg);
    cursor: pointer;
    background: transparent;
    border: none;
    color: var(--color-link);
    transition: background var(--duration-fast) ease;
  }
  .ni-btn:hover {
    background: color-mix(in srgb, var(--color-foreground) 8%, transparent);
  }
  .ni-emoji {
    line-height: 1;
  }
</style>
