<script lang="ts" module>
  import type {
    TemporalInputPresentation,
    TemporalInputProps,
    TemporalInputSize,
  } from './temporal-input';

  export type DateInputPresentation = TemporalInputPresentation;
  export type DateInputSize = TemporalInputSize;
  export type DateInputKind = 'date' | 'datetime-local' | 'month';
  export type DateInputPicker = 'native' | 'calendar';
  export type DateInputProps = TemporalInputProps & {
    kind?: DateInputKind;
    /** Opt into the shared date-only calendar. Other kinds use their native UI. */
    picker?: DateInputPicker;
    /** Whenever the native field or calendar changes the selected value. */
    onValueChange?: (value: string) => void;
  };
</script>

<script lang="ts">
  import type { HTMLInputAttributes } from 'svelte/elements';
  import { checkAccessibleName } from './accessible-name';
  import { temporalInputClass } from './temporal-input';
  import DateCalendar from './DateCalendar.svelte';

  let {
    value = $bindable(''),
    id,
    label,
    labelledBy,
    ariaLabel,
    'aria-labelledby': nativeLabelledBy,
    'aria-label': nativeAriaLabel,
    size = 'md',
    kind = 'date',
    picker = 'native',
    presentation = 'field',
    class: cls = '',
    onValueChange,
    oninput,
    ...rest
  }: DateInputProps = $props();

  const uid = $props.id();
  const inputId = $derived(id ?? `${uid}-date`);
  const chooseCalendar = $derived(picker === 'calendar' && kind === 'date');
  const accessibleLabel = $derived(nativeAriaLabel ?? ariaLabel);
  const accessibleLabelledBy = $derived(nativeLabelledBy ?? labelledBy);
  $effect(
    () =>
      void checkAccessibleName('DateInput', {
        label,
        labelledBy: accessibleLabelledBy,
        ariaLabel: accessibleLabel,
      }),
  );

  function onCalendarChange(next: string) {
    if (next === value) return;
    value = next;
    onValueChange?.(next);
  }

  const onNativeInput: NonNullable<HTMLInputAttributes['oninput']> = (event) => {
    oninput?.(event);
    onValueChange?.(event.currentTarget.value);
  };
</script>

{#snippet nativeField()}
  <input
    {...rest}
    type={kind}
    id={inputId}
    bind:value
    oninput={onNativeInput}
    aria-labelledby={accessibleLabelledBy}
    aria-label={accessibleLabel}
    class={`${temporalInputClass(presentation, size)} ${cls}`}
    data-component="date-input"
    data-size={size}
  />
{/snippet}

{#if label}
  <label for={inputId} class="t-label mb-[var(--space-1)] block">{label}</label>
{/if}
{#if chooseCalendar}
  <DateCalendar
    {inputId}
    {value}
    min={rest.min}
    max={rest.max}
    disabled={rest.disabled ?? false}
    readonly={rest.readonly ?? false}
    onSelect={onCalendarChange}
  >
    {#snippet children()}
      {@render nativeField()}
    {/snippet}
  </DateCalendar>
{:else}
  {@render nativeField()}
{/if}
