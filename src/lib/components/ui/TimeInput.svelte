<script lang="ts" module>
  import type {
    TemporalInputPresentation,
    TemporalInputProps,
    TemporalInputSize,
  } from './temporal-input';

  export type TimeInputPresentation = TemporalInputPresentation;
  export type TimeInputSize = TemporalInputSize;
  export type TimeInputProps = TemporalInputProps;
</script>

<script lang="ts">
  import { checkAccessibleName } from './accessible-name';
  import { temporalInputClass } from './temporal-input';

  let {
    value = $bindable(''),
    id,
    label,
    labelledBy,
    ariaLabel,
    'aria-labelledby': nativeLabelledBy,
    'aria-label': nativeAriaLabel,
    size = 'md',
    presentation = 'field',
    class: cls = '',
    ...rest
  }: TimeInputProps = $props();

  const uid = $props.id();
  const inputId = $derived(id ?? `${uid}-time`);
  const accessibleLabel = $derived(nativeAriaLabel ?? ariaLabel);
  const accessibleLabelledBy = $derived(nativeLabelledBy ?? labelledBy);
  $effect(
    () =>
      void checkAccessibleName('TimeInput', {
        label,
        labelledBy: accessibleLabelledBy,
        ariaLabel: accessibleLabel,
      }),
  );
</script>

{#if label}
  <label for={inputId} class="t-label mb-[var(--space-1)] block">{label}</label>
{/if}
<input
  {...rest}
  type="time"
  id={inputId}
  bind:value
  aria-labelledby={accessibleLabelledBy}
  aria-label={accessibleLabel}
  class={`${temporalInputClass(presentation, size)} ${cls}`}
  data-component="time-input"
  data-size={size}
/>
