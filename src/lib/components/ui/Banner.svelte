<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { FieldName } from '@minion-stack/ui';

  export type BannerTone = 'info' | 'success' | 'warning' | 'danger';
  export type BannerPresentation = 'banner' | 'bare';
  export type BannerProps = FieldName & {
    children: Snippet;
    tone?: BannerTone;
    urgent?: boolean;
    presentation?: BannerPresentation;
    class?: string;
    [key: string]: unknown;
  };

  const TONES: Record<BannerTone, string> = {
    info: 'bg-[var(--color-info-surface)] text-[var(--color-info-fg)] border-[var(--color-info-border)]',
    success:
      'bg-[var(--color-success-surface)] text-[var(--color-success-fg)] border-[var(--color-success-border)]',
    warning:
      'bg-[var(--color-warning-surface)] text-[var(--color-warning-fg)] border-[var(--color-warning-border)]',
    danger:
      'bg-[var(--color-danger-surface)] text-[var(--color-danger-fg)] border-[var(--color-danger-border)]',
  };
</script>

<script lang="ts">
  import { checkAccessibleName } from './accessible-name';
  let {
    children,
    label,
    ariaLabel,
    labelledBy,
    'aria-label': nativeLabel,
    'aria-labelledby': nativeLabelledBy,
    urgent = false,
    tone = 'info',
    presentation = 'banner',
    class: cls = '',
    ...rest
  }: BannerProps = $props();
  const name = $derived(nativeLabel ?? ariaLabel ?? label);
  const nameFrom = $derived(nativeLabelledBy ?? labelledBy);
  const look = $derived(presentation === 'banner' ? `rounded-md border p-3 ${TONES[tone]}` : '');
  $effect(() => void checkAccessibleName('Banner', { ariaLabel: name, labelledBy: nameFrom }));
</script>

<div
  {...rest}
  role={urgent ? 'alert' : 'status'}
  aria-label={name}
  aria-labelledby={nameFrom}
  class={`${look} ${cls}`}
  data-component="banner"
  data-tone={tone}
>
  {@render children()}
</div>
