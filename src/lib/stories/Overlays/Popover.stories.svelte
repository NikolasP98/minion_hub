<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Popover from '$lib/components/ui/Popover.svelte';
  import { popoverInDialog, popoverOnTop, showModal } from './top-layer-play';

  const { Story } = defineMeta({
    title: 'Atoms/Overlays/Popover',
    component: Popover,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '260px' } } },
    argTypes: {
      placement: { control: 'select', options: ['top', 'bottom', 'left', 'right', 'bottom-end'] },
      bare: { control: 'boolean' },
      disabled: { control: 'boolean' },
      viewportContained: { control: 'boolean' },
    },
    args: { placement: 'bottom', bare: false, disabled: false, viewportContained: false },
  });

  const placements = ['top', 'bottom', 'left', 'right', 'bottom-end'] as const;

  const triggerCls =
    'inline-flex items-center gap-1 px-3 h-[var(--control-height-sm)] rounded-[var(--radius-md)] surface-3 text-sm text-foreground';
</script>

<Story name="Open">
  {#snippet template({ children: _children, ...args })}
    <div class="p-8">
      <Popover {...args} open={true} labelledBy="sb-popover-open">
        {#snippet trigger()}<span class={triggerCls} id="sb-popover-open">Filters</span>{/snippet}
        <div class="p-2 text-sm w-56">
          <p class="font-medium text-foreground">Status</p>
          <p class="text-muted-foreground">Any panel content goes here.</p>
        </div>
      </Popover>
    </div>
  {/snippet}
</Story>

<Story name="Trigger (closed)">
  {#snippet template({ children: _children, ...args })}
    <div class="p-8">
      <Popover {...args} labelledBy="sb-popover-closed">
        {#snippet trigger()}<span class={triggerCls} id="sb-popover-closed">Click me</span
          >{/snippet}
        <div class="p-2 text-sm">Opened by the trigger.</div>
      </Popover>
    </div>
  {/snippet}
</Story>

<Story name="Placements">
  {#snippet template()}
    <div class="flex flex-wrap gap-6 p-16 justify-center">
      {#each placements as p (p)}
        <Popover placement={p} labelledBy="sb-popover-{p}">
          {#snippet trigger()}<span class={triggerCls} id="sb-popover-{p}">{p}</span>{/snippet}
          <div class="p-2 text-sm">Placement: {p}</div>
        </Popover>
      {/each}
    </div>
  {/snippet}
</Story>

<Story name="Bare" args={{ bare: true }}>
  {#snippet template({ children: _children, ...args })}
    <div class="p-8">
      <Popover {...args} open={true} labelledBy="sb-popover-bare">
        {#snippet trigger()}<span class={triggerCls} id="sb-popover-bare">Bare panel</span
          >{/snippet}
        <div class="surface-4 rounded-[var(--radius-lg)] p-4 text-sm shadow-lg">
          Child brings its own surface.
        </div>
      </Popover>
    </div>
  {/snippet}
</Story>

<Story name="Icon-only trigger (label)">
  {#snippet template({ children: _children, ...args })}
    <div class="p-8">
      <Popover {...args} label="More options" open={true}>
        {#snippet trigger()}<span class={triggerCls} aria-hidden="true">...</span>{/snippet}
        <div class="p-2 text-sm">The button is named by `label`.</div>
      </Popover>
    </div>
  {/snippet}
</Story>

<Story name="Disabled" args={{ disabled: true }}>
  {#snippet template({ children: _children, ...args })}
    <div class="p-8">
      <Popover {...args} labelledBy="sb-popover-disabled">
        {#snippet trigger()}<span class="{triggerCls} opacity-50" id="sb-popover-disabled"
            >Disabled</span
          >{/snippet}
        <div class="p-2 text-sm">Never shows.</div>
      </Popover>
    </div>
  {/snippet}
</Story>

<Story name="Viewport contained (wide panel)" args={{ viewportContained: true }}>
  {#snippet template({ children: _children, ...args })}
    <div class="p-8">
      <Popover {...args} open={true} labelledBy="sb-popover-wide">
        {#snippet trigger()}<span class={triggerCls} id="sb-popover-wide">Wide panel</span
          >{/snippet}
        <div class="p-3 text-sm w-[1400px]">
          Panel content wider than most viewports; it shrinks and scrolls instead of overflowing.
        </div>
      </Popover>
    </div>
  {/snippet}
</Story>

<Story name="InsideModalDialog" play={popoverInDialog}>
  {#snippet template()}
    <dialog
      {@attach showModal}
      data-testid="clip"
      class="m-auto surface-3 rounded-[var(--radius-lg)] p-4 text-sm text-foreground"
    >
      <p class="mb-2 text-muted-foreground">A modal drawer (top layer).</p>
      <Popover labelledBy="sb-popover-dialog">
        {#snippet trigger()}<span class={triggerCls} id="sb-popover-dialog">Filters</span>{/snippet}
        <div class="p-2 text-sm w-56 h-40">
          <p class="font-medium text-foreground">Status</p>
          <p class="text-muted-foreground">Paints above the dialog, past its edge.</p>
        </div>
      </Popover>
    </dialog>
  {/snippet}
</Story>

<Story name="InsideOverflowHidden" play={popoverOnTop}>
  {#snippet template()}
    <div class="sb-clip-stage">
      <div
        data-testid="clip"
        class="sb-clip-box rounded-[var(--radius-md)] border border-[var(--hairline)]"
      >
        <Popover labelledBy="sb-popover-clip">
          {#snippet trigger()}<span class={triggerCls} id="sb-popover-clip">Filters</span>{/snippet}
          <div class="p-2 text-sm w-56 h-40">Not clipped, not covered.</div>
        </Popover>
      </div>
      <div aria-hidden="true" class="sb-clip-cover surface-4 p-2 text-xs text-muted-foreground">
        A higher z-index sibling over the panel's area.
      </div>
    </div>
  {/snippet}
</Story>
