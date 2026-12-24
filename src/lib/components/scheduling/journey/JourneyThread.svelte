<script lang="ts">
  /**
   * The thread of the page: selected client → their appointment → the step to do now. Decoration
   * only (the same order is in the headings and the step list), so it is hidden from assistive
   * technology and simply absent when an end is off screen or the columns are stacked.
   */
  interface Props {
    /** The positioned element the thread is drawn over. */
    stage: HTMLElement | null;
    /** Pairs of selectors inside `stage`; each pair is one curve, right edge to left edge. */
    links: readonly (readonly [string, string])[];
    /** Changes whenever the ends may have moved for a reason no observer sees. */
    key: string;
  }
  let { stage, links, key }: Props = $props();

  let paths = $state<string[]>([]);

  function measure() {
    if (!stage) return;
    const box = stage.getBoundingClientRect();
    paths = links.flatMap(([a, b]) => {
      const from = stage.querySelector(a)?.getBoundingClientRect();
      const to = stage.querySelector(b)?.getBoundingClientRect();
      if (!from || !to || !from.width || !to.width || to.left < from.right) return [];
      const x1 = from.right - box.left;
      const x2 = to.left - box.left;
      // The end of a tall card is near its top, where its title is.
      const y1 = from.top - box.top + Math.min(from.height / 2, 28);
      const y2 = to.top - box.top + Math.min(to.height / 2, 28);
      if (y1 < 0 || y1 > box.height || y2 < 0 || y2 > box.height) return [];
      const bend = Math.max((x2 - x1) / 2, 12);
      return [`M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`];
    });
  }

  $effect(() => {
    void key;
    void links;
    const root = stage;
    if (!root) return;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const sizes = new ResizeObserver(later);
    sizes.observe(root);
    for (const [a, b] of links)
      for (const sel of [a, b]) {
        const el = root.querySelector(sel);
        if (el) sizes.observe(el);
      }
    const changes = new MutationObserver(later);
    changes.observe(root, { childList: true, subtree: true });
    root.addEventListener('scroll', later, true);
    root.addEventListener('transitionend', later);
    later();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      changes.disconnect();
      root.removeEventListener('scroll', later, true);
      root.removeEventListener('transitionend', later);
    };
  });
</script>

<svg class="thread" aria-hidden="true" focusable="false">
  {#each paths as d, i (i)}
    <path {d} pathLength="1" />
  {/each}
</svg>

<style>
  .thread {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: visible;
    pointer-events: none;
  }
  path {
    fill: none;
    stroke: var(--color-accent);
    stroke-width: 2;
    stroke-linecap: round;
    stroke-dasharray: 1;
    animation: draw var(--duration-slow) var(--ease-standard);
  }
  @keyframes draw {
    from {
      stroke-dashoffset: 1;
    }
    to {
      stroke-dashoffset: 0;
    }
  }
</style>
