import type { FieldName } from '@minion-stack/ui';
import type { HTMLInputAttributes } from 'svelte/elements';

export type TemporalInputSize = 'sm' | 'md';
export type TemporalInputPresentation = 'field' | 'bare';

export type TemporalInputProps = FieldName & {
  /** The browser's normalized date or time string, or an empty string (bindable). */
  value?: string;
  /** Inclusive bounds in the same format as the value. */
  min?: string;
  max?: string;
  /** Step in the native unit, such as seconds for a time. */
  step?: number | 'any';
  id?: string;
  name?: string;
  required?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  oninput?: HTMLInputAttributes['oninput'];
  onchange?: HTMLInputAttributes['onchange'];
  onblur?: HTMLInputAttributes['onblur'];
  onkeydown?: HTMLInputAttributes['onkeydown'];
  size?: TemporalInputSize;
  presentation?: TemporalInputPresentation;
  /** Classes for the native control. */
  class?: string;
  /** Other native input attributes, forwarded without adding a wrapper. */
  [key: string]: unknown;
};

const FIELD =
  'w-full rounded-[var(--radius-md)] bg-[var(--color-surface-1)] border border-[var(--color-border-default)] text-[var(--color-text-primary)] outline-none transition-[border-color,box-shadow] duration-[var(--duration-fast)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:border-[var(--color-accent)] focus-visible:shadow-[var(--shadow-focus)] aria-[invalid=true]:border-[var(--color-danger-border)]';
const SIZE: Record<TemporalInputSize, string> = {
  sm: 'h-[var(--control-height-sm)] px-2.5 text-[length:var(--font-size-label)]',
  md: 'h-[var(--control-height-md)] px-3 text-[length:var(--font-size-body)]',
};

export function temporalInputClass(
  presentation: TemporalInputPresentation,
  size: TemporalInputSize,
) {
  return presentation === 'field' ? `${FIELD} ${SIZE[size]}` : '';
}
