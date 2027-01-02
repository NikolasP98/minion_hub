<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export type StepTrailState = 'done' | 'current' | 'upcoming';
  export interface StepTrailItem {
    id: string;
    title: string;
    state: StepTrailState;
    /** One line beside the title: what was done, or why it waits. */
    summary?: string;
    /** The step has content to open. Without it the row is plain text. */
    openable?: boolean;
  }
  export interface StepTrailProps<S extends StepTrailItem> {
    /** Accessible name of the sequence. */
    label: string;
    steps: readonly S[];
    /** The one expanded step; the host decides which opens by itself. */
    open?: string | null;
    ontoggle?: (id: string) => void;
    content: Snippet<[S]>;
    class?: string;
  }
</script>

<script lang="ts" generics="S extends StepTrailItem">
  /**
   * The remaining steps of one piece of work, top to bottom, joined by a thread. Finished steps
   * stay as one compact line; one step is open at a time. `Stepper` is the horizontal wizard
   * whose panels replace each other; use this one when the whole sequence stays readable.
   */
  import { Check, ChevronDown } from 'lucide-svelte';
  import { Button } from '@minion-stack/ui';
  import * as m from '$lib/paraglide/messages';
  import { iconSizes } from './icon-sizes';

  let {
    label,
    steps,
    open = null,
    ontoggle,
    content,
    class: cls = '',
  }: StepTrailProps<S> = $props();
  const uid = $props.id();

  const stateText = (s: StepTrailState) =>
    s === 'done'
      ? m.step_trail_done()
      : s === 'current'
        ? m.step_trail_current()
        : m.step_trail_upcoming();
</script>

<ol class="trail {cls}" aria-label={label} data-component="step-trail">
  {#each steps as step, i (step.id)}
    {@const expanded = open === step.id && step.openable !== false}
    <li
      class="step"
      data-part="step"
      data-state={step.state}
      data-step={step.id}
      aria-current={step.state === 'current' ? 'step' : undefined}
    >
      <span class="dot" data-part="dot" aria-hidden="true">
        {#if step.state === 'done'}<Check size={iconSizes.xs} />{:else}{i + 1}{/if}
      </span>
      <div class="card">
        {#if step.openable !== false && ontoggle}
          <Button
            variant="ghost"
            class="head"
            aria-expanded={expanded}
            aria-controls="{uid}-{step.id}"
            onclick={() => ontoggle(step.id)}
          >
            <span class="text">
              <span class="t-label title">{step.title}</span>
              <span class="sr-only">{stateText(step.state)}</span>
              {#if step.summary}<span class="t-caption">{step.summary}</span>{/if}
            </span>
            <ChevronDown
              size={iconSizes.sm}
              class={expanded ? 'chev is-open' : 'chev'}
              aria-hidden="true"
            />
          </Button>
        {:else}
          <div class="head plain">
            <span class="text">
              <span class="t-label title">{step.title}</span>
              <span class="sr-only">{stateText(step.state)}</span>
              {#if step.summary}<span class="t-caption">{step.summary}</span>{/if}
            </span>
          </div>
        {/if}
        <div id="{uid}-{step.id}" class="content" hidden={!expanded}>
          {#if expanded}{@render content(step)}{/if}
        </div>
      </div>
    </li>
  {/each}
</ol>

<style>
  .trail {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .step {
    position: relative;
    display: grid;
    grid-template-columns: 1.5rem minmax(0, 1fr);
    column-gap: var(--space-2);
  }
  /* The thread: from this step's dot to the next one's. */
  .step:not(:last-child)::before {
    content: '';
    position: absolute;
    left: 0.75rem;
    top: var(--space-6);
    bottom: calc(-1 * var(--space-6));
    width: 2px;
    translate: -50% 0;
    background: var(--color-border-strong);
  }
  .step[data-state='done']:not(:last-child)::before {
    background: var(--color-accent);
  }
  .dot {
    position: relative;
    display: grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    margin-top: var(--space-2);
    border: 2px solid var(--color-border-strong);
    border-radius: var(--radius-full);
    background: var(--color-surface-1);
    color: var(--color-text-secondary);
    font-size: var(--font-size-caption);
    font-variant-numeric: tabular-nums;
  }
  .step[data-state='done'] .dot {
    border-color: var(--color-accent);
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .step[data-state='current'] .dot {
    border-color: var(--color-accent);
    color: var(--color-link);
  }
  .card {
    min-width: 0;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface-1);
  }
  .step[data-state='done'] .card {
    border-color: transparent;
    background: transparent;
  }
  .card :global(.head),
  .head.plain {
    display: flex;
    align-items: center;
    width: 100%;
    height: auto;
    min-height: var(--control-height-touch);
    padding: var(--space-2) var(--space-3);
    text-align: left;
    white-space: normal;
  }
  .card :global(.head > span) {
    display: flex;
    justify-content: space-between;
    width: 100%;
    height: auto;
  }
  .text {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    min-width: 0;
  }
  .title {
    color: var(--color-text-primary);
  }
  .step[data-state='upcoming'] .title {
    color: var(--color-text-secondary);
  }
  .card :global(.chev) {
    flex: none;
    transition: rotate var(--duration-fast) var(--ease-standard);
  }
  .card :global(.chev.is-open) {
    rotate: 180deg;
  }
  .content:not([hidden]) {
    padding: 0 var(--space-3) var(--space-3);
  }
</style>
