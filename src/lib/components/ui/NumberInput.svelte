<script lang="ts" module>
  import type { FieldName } from '@minion-stack/ui';
  import type { HTMLInputAttributes } from 'svelte/elements';

  export type NumberInputSize = 'sm' | 'md';
  export type NumberInputPresentation = 'field' | 'bare';
  export type NumberInputEngine = 'native' | 'zag';
  export type NumberInputBinding = 'value' | 'draft' | 'controlled';
  /** Some callers seed a native draft with a string. An edit yields a number or null. */
  export type NumberInputDraft = number | string | null;

  type InputMetadata = Pick<
    HTMLInputAttributes,
    | 'name'
    | 'form'
    | 'autocomplete'
    | 'inputmode'
    | 'title'
    | 'tabindex'
    | 'aria-describedby'
    | 'aria-errormessage'
  > & {
    [attribute: `data-${string}`]: string | number | boolean | null | undefined;
  };

  type Common = InputMetadata & {
    value?: number | null;
    min?: number;
    max?: number;
    placeholder?: string;
    disabled?: boolean;
    readonly?: boolean;
    required?: boolean;
    invalid?: boolean;
    id?: string;
    size?: NumberInputSize;
    presentation?: NumberInputPresentation;
    class?: string;
    onValueChange?: (value: number | null) => void;
    /** On blur or Enter, when the numeric value has changed. */
    onValueCommit?: (value: number | null) => void;
    oninput?: HTMLInputAttributes['oninput'];
    onchange?: HTMLInputAttributes['onchange'];
    onfocus?: HTMLInputAttributes['onfocus'];
    onblur?: HTMLInputAttributes['onblur'];
    onkeydown?: HTMLInputAttributes['onkeydown'];
  };

  // Only the public wrapper accepts callers and requires a FieldName. The
  // private Zag renderer receives the already-checked name's individual props.
  export type ZagNumberInputProps = Common &
    Partial<FieldName> & {
      engine: 'zag';
      step?: number;
    };

  export type NumberInputProps = Common &
    FieldName & {
      /** Native by default. Opt in to Zag only to choose its parser and keyboard behavior. */
      engine?: NumberInputEngine;
      /** Native supports `any`. Zag uses a numeric step (default 1). */
      step?: number | 'any';
      /** Native only. Select once per instance: bind:value (default), bind:draft, or parent-controlled nativeValue. */
      binding?: NumberInputBinding;
      /** With binding="controlled", the parent owns the draft and updates it from oninput. */
      nativeValue?: NumberInputDraft;
      /** With binding="draft", accepts a textual or unset seed and writes numeric/null edits. */
      draft?: NumberInputDraft;
      /** Native only. Forwarded unless the wrapper marks the field invalid. */
      'aria-invalid'?: HTMLInputAttributes['aria-invalid'];
    };

  const SIZE: Record<NumberInputSize, string> = {
    sm: 'h-[var(--control-height-sm)] px-2.5 text-[length:var(--font-size-label)]',
    md: 'h-[var(--control-height-md)] px-3 text-[length:var(--font-size-body)]',
  };
  const FIELD =
    'w-full rounded-[var(--radius-md)] bg-[var(--color-surface-1)] border border-[var(--color-border-default)] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] outline-none transition-[border-color,box-shadow] duration-[var(--duration-fast)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:border-[var(--color-accent)] focus-visible:shadow-[var(--shadow-focus)] data-[invalid]:border-[var(--color-danger-border)]';
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { checkAccessibleName } from './accessible-name';
  import ZagNumberInput from './ZagNumberInput.svelte';

  let {
    engine = 'native',
    binding = 'value',
    value = $bindable(),
    draft = $bindable(),
    nativeValue,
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
    presentation = 'field',
    class: cls = '',
    onValueChange,
    onValueCommit,
    oninput,
    onchange,
    onfocus,
    onblur,
    onkeydown,
    label,
    labelledBy,
    ariaLabel,
    'aria-labelledby': nativeLabelledBy,
    'aria-label': nativeAriaLabel,
    'aria-invalid': nativeAriaInvalid,
    ...rest
  }: NumberInputProps = $props();

  const uid = $props.id();
  const inputId = $derived(id ?? uid);
  const nativeBinding = untrack(() => binding);
  const nativeSeed = untrack(() => nativeValue);

  function syncNativeValue(input: HTMLInputElement) {
    let previous: NumberInputDraft | undefined;
    $effect(() => {
      const next = nativeValue;
      const normalized = next ?? undefined;
      if (previous === normalized) return;
      previous = normalized;
      // The spread handles attributes, not controlled edits. Match Svelte's
      // direct value setter: compare the raw value before coercing a write.
      // A controller's '' retains a partial exponent, but null clears it.
      if (input.value !== next) input.value = String(next ?? '');
    });
  }
  const name = $derived({
    'aria-labelledby': nativeLabelledBy ?? labelledBy,
    'aria-label': nativeAriaLabel ?? ariaLabel,
  });
  $effect(
    () =>
      void checkAccessibleName('NumberInput', {
        label,
        labelledBy: name['aria-labelledby'],
        ariaLabel: name['aria-label'],
      }),
  );
  const look = $derived(presentation === 'field' ? FIELD + ' ' + SIZE[size] : '');
  const current = $derived(
    nativeBinding === 'controlled' ? nativeValue : nativeBinding === 'draft' ? draft : value,
  );
  const outOfRange = $derived(
    current != null &&
      current !== '' &&
      ((min !== undefined && Number(current) < min) ||
        (max !== undefined && Number(current) > max)),
  );
  const visiblyInvalid = $derived(invalid || outOfRange);

  let committed: number | null = null;
  function nativeNumber(input: HTMLInputElement): number | null {
    return Number.isNaN(input.valueAsNumber) ? null : input.valueAsNumber;
  }
  function commit(input: HTMLInputElement) {
    const next = nativeNumber(input);
    if (next !== committed) {
      committed = next;
      onValueCommit?.(next);
    }
  }

  // Keep the event and binding in the browser. In particular, do not re-render
  // a partial exponent/sign or rewrite a valid draft as canonical text.
  const nativeProps = $derived({
    ...rest,
    ...name,
    id: inputId,
    'aria-invalid': visiblyInvalid ? ('true' as const) : nativeAriaInvalid,
    'data-invalid': visiblyInvalid ? '' : undefined,
    'data-component': 'number-input',
    'data-size': size,
    class: look + ' ' + cls,
    min,
    max,
    step,
    placeholder,
    disabled,
    readonly,
    required,
    onchange,
    oninput: ((event) => {
      oninput?.(event);
      if (nativeBinding === 'controlled') onValueChange?.(nativeNumber(event.currentTarget));
    }) satisfies HTMLInputAttributes['oninput'],
    onfocus: ((event) => {
      committed = nativeNumber(event.currentTarget);
      onfocus?.(event);
    }) satisfies HTMLInputAttributes['onfocus'],
    onblur: ((event) => {
      onblur?.(event);
      commit(event.currentTarget);
    }) satisfies HTMLInputAttributes['onblur'],
    onkeydown: ((event) => {
      onkeydown?.(event);
      if (event.key === 'Enter' && !event.defaultPrevented && !event.isComposing)
        commit(event.currentTarget);
    }) satisfies HTMLInputAttributes['onkeydown'],
  });
</script>

{#if engine === 'zag'}
  <ZagNumberInput
    {...rest}
    engine="zag"
    bind:value
    {min}
    {max}
    step={step === 'any' ? undefined : step}
    {placeholder}
    {disabled}
    {readonly}
    {required}
    {invalid}
    {id}
    {size}
    class={look + ' ' + cls}
    {label}
    {labelledBy}
    {ariaLabel}
    {...name}
    {onValueChange}
    {onValueCommit}
    {oninput}
    {onchange}
    {onfocus}
    {onblur}
    {onkeydown}
  />
{:else}
  {#if label}
    <label for={inputId} class="t-label mb-[var(--space-1)] block">{label}</label>
  {/if}
  {#if nativeBinding === 'controlled'}
    <input {...nativeProps} type="number" value={nativeSeed} {@attach syncNativeValue} />
  {:else}
    <input
      {...nativeProps}
      type="number"
      bind:value={
        () => (nativeBinding === 'draft' ? draft : value),
        (next) => {
          // Svelte's binding reads number/null from input[type=number]; the
          // binding's getter can also supply an incumbent textual seed.
          const numeric = typeof next === 'number' ? next : null;
          if (nativeBinding === 'draft') draft = numeric;
          else value = numeric;
          onValueChange?.(numeric);
        }
      }
    />
  {/if}
{/if}
