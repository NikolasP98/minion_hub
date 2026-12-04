<script lang="ts" module>
  export type FormFieldOrientation = 'stacked' | 'inline';
  export type FormControlProps = {
    id: string;
    /** The field's own visible label, so a control that requires a name by type (the package
     *  `Input`, `Textarea`, `Select`) gets it from the spread. Same text as the `<label for>`. */
    'aria-labelledby': string;
    disabled: boolean;
    required: boolean;
    'aria-invalid'?: 'true';
    'aria-describedby'?: string;
    'aria-errormessage'?: string;
  };
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    id?: string;
    label: string;
    helper?: string;
    error?: string;
    required?: boolean;
    disabled?: boolean;
    orientation?: FormFieldOrientation;
    hideLabel?: boolean;
    children: Snippet<[FormControlProps]>;
    class?: string;
  }

  let {
    id,
    label,
    helper,
    error,
    required = false,
    disabled = false,
    orientation = 'stacked',
    hideLabel = false,
    children,
    class: cls = '',
  }: Props = $props();

  const uid = $props.id();
  const fieldId = $derived(id ?? `${uid}-control`);
  const labelId = `${uid}-label`;
  const helperId = `${uid}-helper`;
  const errorId = `${uid}-error`;
  // TODO(handoff): describedby lists helper before error while the DOM renders error first;
  // align both FormFields (shared copy is packed) in the next design-system pack — see
  // proposals/2026-10-16-design-system-durability.md follow-ups.
  const describedBy = $derived(
    [helper ? helperId : undefined, error ? errorId : undefined].filter(Boolean).join(' ') ||
      undefined,
  );
  const controlProps = $derived<FormControlProps>({
    id: fieldId,
    'aria-labelledby': labelId,
    disabled,
    required,
    'aria-invalid': error ? 'true' : undefined,
    'aria-describedby': describedBy,
    'aria-errormessage': error ? errorId : undefined,
  });
</script>

<div
  data-component="form-field"
  data-orientation={orientation}
  data-invalid={error ? 'true' : undefined}
  data-disabled={disabled ? 'true' : undefined}
  class={`form-field ${cls}`}
>
  <label for={fieldId} class:visually-hidden={hideLabel}>
    <!-- aria-labelledby points here, not at the label: the space before the hidden mark would end the name. -->
    <span id={labelId}>{label}</span>
    {#if required}<span class="required-mark" aria-hidden="true">*</span>{/if}
  </label>
  <div data-part="control">{@render children(controlProps)}</div>
  {#if error}
    <!-- Tied to the control (aria-describedby / aria-errormessage): read with the field,
         announced politely when it appears. The form's own submit error is the alert.
         TODO(handoff): the packaged twin (`FormField` in @minion-stack/ui, 5 hub screens) still
         renders its error as role="alert" with no aria-errormessage; it needs a package release
         (accessibility program ledger, item 23). -->
    <p id={errorId} data-part="error" role="status">{error}</p>
  {/if}
  {#if helper}
    <p id={helperId} data-part="helper">{helper}</p>
  {/if}
</div>

<style>
  .form-field {
    display: grid;
    gap: var(--space-field-gap, 8px);
    min-width: 0;
  }
  .form-field[data-orientation='inline'] {
    grid-template-columns: minmax(8rem, 0.35fr) minmax(0, 1fr);
    align-items: start;
    column-gap: var(--space-4, 16px);
  }
  .form-field[data-orientation='inline'] [data-part='helper'],
  .form-field[data-orientation='inline'] [data-part='error'] {
    grid-column: 2;
  }
  label {
    color: var(--color-text-secondary, var(--color-muted));
    font-size: var(--font-size-label, 12px);
    line-height: var(--line-height-compact, 16px);
    font-weight: var(--font-weight-medium, 500);
    letter-spacing: var(--letter-spacing-label, 0.04em);
  }
  .required-mark {
    margin-left: var(--space-0-5, 2px);
    color: var(--color-danger-fg, var(--color-destructive));
  }
  [data-part='control'] {
    min-width: 0;
  }
  [data-part='helper'],
  [data-part='error'] {
    margin: 0;
    font-size: var(--font-size-caption, 12px);
    line-height: var(--line-height-compact, 16px);
  }
  [data-part='helper'] {
    color: var(--color-text-tertiary, var(--color-muted-foreground));
  }
  [data-part='error'] {
    color: var(--color-danger-fg, var(--color-destructive));
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  @media (max-width: 767.98px) {
    .form-field[data-orientation='inline'] {
      grid-template-columns: minmax(0, 1fr);
    }
    .form-field[data-orientation='inline'] [data-part='helper'],
    .form-field[data-orientation='inline'] [data-part='error'] {
      grid-column: 1;
    }
  }
</style>
