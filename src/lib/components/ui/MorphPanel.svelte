<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface MorphPanelProps {
    /** Shows the panel over the base. Flipping it mid-way turns the same motion around. */
    open: boolean;
    /** What the panel grows out of and shrinks back into; asked again on every change. */
    origin?: () => HTMLElement | null | undefined;
    /** Stays mounted (scroll position, loaded data) and is inert while covered. */
    base: Snippet;
    /** Stays mounted until the closing motion ends. */
    children: Snippet;
    /** The closing motion ended: the host may drop what the panel was showing. */
    onclosed?: () => void;
    class?: string;
  }
</script>

<script lang="ts">
  /**
   * One surface that turns into another: the panel opens out of an element of the base (a
   * calendar event into its details) and closes back into it. One Web Animation runs both ways,
   * so a change of mind reverses it from where it is. Reduced motion swaps at once.
   */
  import { untrack } from 'svelte';

  let { open, origin, base, children, onclosed, class: cls = '' }: MorphPanelProps = $props();

  let root = $state<HTMLElement | null>(null);
  let panel = $state<HTMLElement | null>(null);
  let mounted = $state(untrack(() => open));
  /** First paint already open: nothing to grow from. */
  let settledOpen = untrack(() => open);
  let motion: Animation | null = null;
  /** The base keeps the width it had when it was covered: the host may give the panel another
   *  one, and laying out a hidden calendar on every frame of that is what drops frames. */
  let baseWidth = $state<number | null>(null);

  $effect.pre(() => {
    if (!open || mounted) return;
    mounted = true;
    baseWidth = root?.clientWidth ?? null;
  });

  function insetOf(): string {
    const from = origin?.()?.getBoundingClientRect();
    const box = root?.getBoundingClientRect();
    if (!box) return 'inset(0)';
    if (!from || !from.width) return `inset(${box.height * 0.08}px ${box.width * 0.08}px)`;
    const clamp = (n: number, max: number) => Math.round(Math.max(0, Math.min(n, max)));
    const top = clamp(from.top - box.top, box.height);
    const left = clamp(from.left - box.left, box.width);
    const right = clamp(box.right - from.right, box.width - left);
    const bottom = clamp(box.bottom - from.bottom, box.height - top);
    return `inset(${top}px ${right}px ${bottom}px ${left}px round var(--radius-lg))`;
  }

  function finish() {
    motion?.cancel();
    motion = null;
    if (open) {
      settledOpen = true;
      return;
    }
    settledOpen = false;
    mounted = false;
    baseWidth = null;
    onclosed?.();
  }

  $effect(() => {
    const el = panel;
    const opening = open;
    if (!el) return;
    untrack(() => {
      if (motion) {
        motion.updatePlaybackRate(opening ? 1 : -1);
        motion.play();
        return;
      }
      if (opening === settledOpen) return;
      const style = getComputedStyle(el);
      const raw = style.getPropertyValue('--duration-slow').trim();
      const ms = raw.endsWith('ms') ? parseFloat(raw) : parseFloat(raw) * 1000;
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (still || !ms || typeof el.animate !== 'function') return finish();
      motion = el.animate(
        [
          { clipPath: insetOf(), opacity: 0.4 },
          { opacity: 1, offset: 0.35 },
          { clipPath: 'inset(0px 0px 0px 0px round var(--radius-lg))', opacity: 1 },
        ],
        {
          duration: ms,
          easing: style.getPropertyValue('--ease-standard').trim() || 'ease',
          fill: 'both',
        },
      );
      if (!opening) {
        motion.currentTime = ms;
        motion.playbackRate = -1;
      }
      motion.onfinish = finish;
    });
  });

  $effect(() => () => motion?.cancel());
</script>

<div bind:this={root} class="morph {cls}" data-component="morph-panel" data-open={open}>
  <div
    class="base"
    class:covered={open}
    inert={open}
    style:width={baseWidth === null ? undefined : `${baseWidth}px`}
  >
    {@render base()}
  </div>
  {#if mounted}
    <div bind:this={panel} class="panel" data-part="panel" inert={!open}>
      {@render children()}
    </div>
  {/if}
</div>

<style>
  .morph {
    position: relative;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
  .base,
  .panel {
    grid-area: 1 / 1;
  }
  .base {
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
    transition: opacity var(--duration-normal) var(--ease-standard);
  }
  .base.covered {
    opacity: 0.35;
  }
  .panel {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--color-surface-1);
  }
</style>
