<script lang="ts" module>
  /** `null` for an empty field and for a partial entry that is not a number yet ("-", "."). */
  const toNumber = (raw: string) => {
    const number = Number(raw);
    return raw.trim() === '' || !Number.isFinite(number) ? null : number;
  };
  const toRaw = (value: number | null | undefined) =>
    value == null || Number.isNaN(value) ? '' : String(value);
</script>

<script lang="ts">
  import * as numberInput from '@zag-js/number-input';
  import { mergeProps, normalizeProps, useMachine } from '@zag-js/svelte';
  import type { ZagNumberInputProps } from './NumberInput.svelte';

  let {
    engine: _engine,
    value = $bindable(),
    min,
    max,
    step,
    placeholder,
    disabled = false,
    readonly = false,
    required = false,
    invalid = false,
    id,
    size = 'md',
    class: cls = '',
    onValueChange,
    onValueCommit,
    label,
    labelledBy,
    ariaLabel,
    'aria-labelledby': nativeLabelledBy,
    'aria-label': nativeAriaLabel,
    ...rest
  }: ZagNumberInputProps = $props();

  const machineId = $props.id();

  // The text being typed ("1." on the way to "1.5") stays as typed while it means the bound
  // number; a new number from outside replaces it.
  let raw = $state(toRaw(value));
  const shown = $derived(toNumber(raw) === (value ?? null) ? raw : toRaw(value));
  let committedValue: number | null = null;

  const service = useMachine(numberInput.machine, () => {
    // An `undefined` key would override Zag's own default (min, max, step), so leave it out.
    const limits = Object.fromEntries(
      Object.entries({ min, max, step }).filter(([, limit]) => limit !== undefined),
    );
    return {
      id: machineId,
      ids: id ? { input: id } : undefined,
      ...limits,
      value: shown,
      disabled,
      readOnly: readonly,
      required,
      // Zag ignores the range once `invalid` is set at all, so `false` must stay unset.
      invalid: invalid || undefined,
      // Like a native number field: an out-of-range value stays as typed and is marked invalid.
      allowOverflow: true,
      locale: 'en-US',
      onValueChange(details: numberInput.ValueChangeDetails) {
        raw = details.value;
        value = toNumber(details.value);
        onValueChange?.(value);
      },
      onFocusChange({ focused }) {
        if (focused) committedValue = toNumber(shown);
      },
      onValueCommit(details: numberInput.ValueChangeDetails) {
        const next = toNumber(details.value);
        if (next === committedValue) return;
        committedValue = next;
        onValueCommit?.(next);
      },
    };
  });

  const api = $derived(numberInput.connect(service, normalizeProps));
  const inputProps = $derived.by(() => {
    const { onkeydown, ...props } = api.getInputProps();
    return {
      ...props,
      onkeydown(event: Parameters<NonNullable<typeof onkeydown>>[0]) {
        if (event.defaultPrevented || event.isComposing || disabled || readonly) return;
        // Without a declared bound, let Home/End move the text caret instead of using
        // Zag's internal safe-integer sentinels as user-facing values.
        if (
          (event.key === 'Home' && min === undefined) ||
          (event.key === 'End' && max === undefined)
        )
          return;
        if (event.key === 'PageUp' || event.key === 'PageDown') {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          service.send({
            type: event.key === 'PageUp' ? 'INPUT.ARROW_UP' : 'INPUT.ARROW_DOWN',
            step: 10 * (step ?? 1),
          });
          return;
        }
        onkeydown?.(event);
      },
    };
  });
  const name = $derived({
    'aria-labelledby': nativeLabelledBy ?? labelledBy,
    'aria-label': nativeAriaLabel ?? ariaLabel,
  });
</script>

{#if label}
  <label {...api.getLabelProps()} class="t-label mb-[var(--space-1)] block">{label}</label>
{/if}
<input
  {...mergeProps(inputProps, rest)}
  {...name}
  {placeholder}
  class={cls}
  data-component="number-input"
  data-size={size}
/>
