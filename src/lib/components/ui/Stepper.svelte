<script lang="ts" module>
  import * as stepsMachine from '@zag-js/steps';
  import { normalizeProps } from '@zag-js/svelte';
  import type { Snippet } from 'svelte';

  function connectStepper(service: stepsMachine.Service) {
    return stepsMachine.connect(service, normalizeProps);
  }

  export type StepperApi = ReturnType<typeof connectStepper>;
  export interface StepperProps {
    label: string;
    steps: readonly { title: string }[];
    step?: number;
    linear?: boolean;
    children: Snippet<[StepperApi]>;
  }
</script>

<script lang="ts">
  import { useMachine } from '@zag-js/svelte';
  import { Check } from 'lucide-svelte';
  import { Button, iconSizes } from '$lib/components/ui';
  import { normalizeButtonProps } from '$lib/components/users/button-props';
  import { checkAccessibleName } from './accessible-name';

  let { label, steps, step = $bindable(0), linear = false, children }: StepperProps = $props();
  const id = $props.id();
  let list = $state<HTMLDivElement>();
  const service = useMachine(stepsMachine.machine, () => ({
    id,
    count: steps.length,
    step,
    linear,
    onStepChange: ({ step: next }) => (step = next),
  }));
  const api = $derived(connectStepper(service));
  $effect(() => void checkAccessibleName('Stepper', { ariaLabel: label }));

  function handleStepKey(event: KeyboardEvent, index: number) {
    if (linear || event.defaultPrevented) return;
    const last = steps.length - 1;
    let target: number;
    switch (event.key) {
      case 'ArrowLeft':
        target = index > 0 ? index - 1 : last;
        break;
      case 'ArrowRight':
        target = index < last ? index + 1 : 0;
        break;
      case 'Home':
        target = 0;
        break;
      case 'End':
        target = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    api.setStep(target);
    list?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus();
  }
</script>

<div class="steps-root" {...api.getRootProps()} data-component="stepper">
  <div class="steps-list" {...api.getListProps()} aria-label={label} bind:this={list}>
    {#each steps as item, index (index)}
      <div class="step-item" {...api.getItemProps({ index })}>
        <Button
          variant="ghost"
          {...normalizeButtonProps(api.getTriggerProps({ index }))}
          tabindex={index === Math.min(step, steps.length - 1) ? 0 : -1}
          onkeydown={(event) => handleStepKey(event, index)}
          class="step-trigger"
        >
          <span class="step-indicator" {...api.getIndicatorProps({ index })}>
            {#if api.getItemState({ index }).completed}
              <Check size={iconSizes.xs} />
            {:else}
              {index + 1}
            {/if}
          </span>
          <span class="step-label">{item.title}</span>
        </Button>
        {#if index < steps.length - 1}
          <div class="step-separator" {...api.getSeparatorProps({ index })}></div>
        {/if}
      </div>
    {/each}
  </div>
  {@render children(api)}
</div>

<style>
  .steps-root {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }

  .steps-list {
    display: flex;
    align-items: center;
    padding: var(--space-3) var(--space-6);
    border-bottom: 1px solid var(--color-border);
    flex-shrink: 0;
    gap: 0;
  }

  .step-item {
    display: flex;
    align-items: center;
    flex: 1;
  }

  .steps-list :global(.step-trigger) {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    background: transparent;
    border: none;
    cursor: pointer;
    padding: var(--space-0-5);
    border-radius: var(--radius-sm);
    white-space: nowrap;
    transition: opacity var(--duration-fast);
  }
  .steps-list :global(.step-trigger:hover) {
    opacity: 0.8;
  }

  .step-indicator {
    width: calc(var(--control-height-xs) - var(--space-0-5));
    height: calc(var(--control-height-xs) - var(--space-0-5));
    border-radius: var(--radius-full);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: var(--font-size-caption);
    font-weight: 600;
    flex-shrink: 0;
    border: 1.5px solid var(--color-border);
    color: var(--color-muted);
    background: var(--color-bg2);
    transition: all var(--duration-normal);
  }

  .steps-list :global(.step-trigger[data-current]) .step-indicator {
    border-color: var(--color-accent);
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }

  .steps-list :global(.step-trigger[data-complete]) .step-indicator {
    border-color: var(--color-accent);
    background: var(--color-accent);
    color: var(--color-on-accent);
  }

  .step-label {
    font-size: var(--font-size-caption);
    color: var(--color-muted);
    transition: color var(--duration-fast);
  }

  .steps-list :global(.step-trigger[data-current]) .step-label {
    color: var(--color-foreground);
    font-weight: 600;
  }

  .steps-list :global(.step-trigger[data-complete]) .step-label {
    color: var(--color-foreground);
  }

  .step-separator {
    flex: 1;
    height: 1px;
    background: var(--color-border);
    margin: 0 var(--space-2);
    min-width: var(--space-3);
  }

  .steps-list :global(.step-trigger[data-complete]) ~ .step-separator {
    background: var(--color-accent);
  }
</style>
