<script lang="ts" module>
  export type DialogSize = 'sm' | 'md' | 'lg' | 'xl';
  export type DialogVariant = 'default' | 'crt' | 'voxelized' | 'canvas' | 'terminal';
  export type DialogCloseReason = 'close-button' | 'cancel' | 'backdrop' | 'programmatic';
  /** `bare`: no surface, header or padding of its own; the caller draws the panel (command palette). */
  export type DialogPresentation = 'dialog' | 'sheet' | 'bare';
  export type DialogRole = 'dialog' | 'alertdialog';
  /** A dialog always has an accessible name: its own `title`, or the id of a visible heading. */
  export type DialogName =
    { title: string; labelledBy?: string } | { title?: string; labelledBy: string };
  export type SheetPlacement = 'left' | 'right' | 'bottom';
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { Snippet } from 'svelte';
  import { X } from 'lucide-svelte';
  import { Button } from '@minion-stack/ui';
  import * as m from '$lib/paraglide/messages';
  import { track } from '$lib/analytics/track';
  import { acquireDialogScrollLock } from './dialog-scroll-lock';
  import { assertDialogLabel } from './dialog';
  import { registerLayer } from '../floating-layer.svelte';

  type Props = DialogName & {
    open?: boolean;
    /** `alertdialog` for a prompt that interrupts for a decision (confirmations). */
    role?: DialogRole;
    description?: string;
    describedBy?: string;
    size?: DialogSize;
    variant?: DialogVariant;
    presentation?: DialogPresentation;
    placement?: SheetPlacement;
    dismissible?: boolean;
    hideClose?: boolean;
    initialFocus?: string;
    /** Selector of what receives focus when the control that opened the dialog is gone by the time
     *  it closes (the action removed it). Must be focusable, e.g. `tabindex="-1"`. */
    fallbackFocus?: string;
    /** The host considers its content unsaved regardless of local typing
     *  (e.g. a picker pick, a checkbox, a programmatic prefill). ORed with the
     *  dialog's own typed-input tracking. */
    dirty?: boolean;
    /** Set false to skip the discard-confirmation entirely (rare: a dialog
     *  that is always safe to lose, e.g. a pure filter/search surface). */
    guardDismiss?: boolean;
    /** `clear` = no dim or blur behind the dialog: for a small prompt anchored on a canvas,
     *  where the user must keep seeing what it refers to. Still modal. */
    backdrop?: 'dim' | 'clear';
    /** `bare` only: `top` sits near the top of the screen (the command palette); the default
     *  centres the caller's surface like any other dialog. */
    align?: 'center' | 'top';
    onclose?: (reason: DialogCloseReason) => void;
    header?: Snippet;
    children?: Snippet;
    footer?: Snippet;
    class?: string;
  };

  let {
    open = $bindable(false),
    role,
    title,
    labelledBy,
    description,
    describedBy,
    size = 'md',
    variant = 'default',
    presentation = 'dialog',
    placement = 'right',
    dismissible = true,
    hideClose = false,
    initialFocus,
    fallbackFocus,
    dirty = false,
    guardDismiss = true,
    backdrop = 'dim',
    align = 'center',
    onclose,
    header,
    children,
    footer,
    class: cls = '',
  }: Props = $props();

  // Only an OPEN dialog needs its accessible name: callers routinely mount a
  // closed dialog with an empty title until there is something to edit
  // (SecretsSection → SecretEditModal on /settings), and asserting at mount
  // threw on every client-side navigation to such a page.
  $effect.pre(() => {
    if (open) assertDialogLabel(title, labelledBy);
  });

  const uid = $props.id();
  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-description`;
  const accessibleTitleId = $derived(labelledBy ?? (title ? titleId : undefined));
  // A bare dialog renders no heading, so its `title` is the accessible name directly.
  const bareName = $derived(presentation === 'bare' && !labelledBy ? title : undefined);
  const accessibleDescriptionId = $derived(
    describedBy ?? (description ? descriptionId : undefined),
  );

  let dialogElement = $state<HTMLDialogElement>();
  let releaseScrollLock: (() => void) | undefined;
  let returnFocus: HTMLElement | null = null;
  let closeEmitted = false;
  // True while the panel/backdrop plays its exit animation — the native
  // dialog stays open (and mounted) until its exit animations settle.
  let closing = $state(false);

  // Dirty-guard: a typed-into field inside the content marks the dialog
  // touched, independent of the caller's own `dirty` prop. Either one blocks
  // a user-initiated dismissal (backdrop/Escape/close-button) behind a
  // "discard changes?" prompt — a programmatic `open = false` (the caller
  // closing after a successful save) is never guarded.
  let touched = $state(false);
  let discardOpen = $state(false);
  let pendingCloseReason = $state<DialogCloseReason | null>(null);
  let discardDialogElement = $state<HTMLDialogElement>();
  const discardTitleId = `${uid}-discard-title`;

  function isDirtyIgnoredTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (target.closest('[data-dirty-ignore]')) return true;
    if (target instanceof HTMLInputElement && target.type === 'search') return true;
    return target.closest('[role="searchbox"]') !== null;
  }

  function handleContentChange(event: Event) {
    if (isDirtyIgnoredTarget(event.target)) return;
    touched = true;
  }
  // A host that re-baselines after a committed write (`dirty` true → false)
  // is saying "nothing left to lose": forget the native-input `touched` too,
  // otherwise a form whose item already exists still prompts "discard
  // changes?" on X / Escape (owner 2026-10-10). Picker's quick-add had this
  // escape hatch privately; this is the shared one.
  let wasDirty = false;
  $effect(() => {
    const now = dirty;
    untrack(() => {
      if (wasDirty && !now) touched = false;
      wasDirty = now;
    });
  });
  // Custom controls must supply `dirty` from an explicit baseline comparison.
  // Their callbacks are not native DOM change events. Initialization/search do
  // not count as edits; after acknowledgement update the baseline (true→false).
  // See dialog-dirty-harness.svelte and the mounted dirty contract tests.

  function releaseModalState() {
    releaseScrollLock?.();
    releaseScrollLock = undefined;
    const target = returnFocus;
    // TODO(handoff): native close plus this queued focus overwrites a one-shot opener redirect; meta proposals/2026-12-06-dialog-opener-redirect.md.
    if (target?.isConnected) queueMicrotask(() => target.focus());
    else if (target && fallbackFocus)
      queueMicrotask(() => document.querySelector<HTMLElement>(fallbackFocus)?.focus());
    returnFocus = null;
  }

  function emitClose(reason: DialogCloseReason) {
    if (closeEmitted) return;
    closeEmitted = true;
    onclose?.(reason);
  }

  /** Close as X and Escape do, discard question included: for a Close button in the footer. */
  export function requestClose(reason: DialogCloseReason) {
    if (!open) return;
    if (guardDismiss && (dirty || touched)) {
      pendingCloseReason = reason;
      discardOpen = true;
      // Monitoring (owner ask 2026-10-07): how often users are one click away
      // from losing a form, and on which overlay. `title` is static i18n copy.
      track('form_discard_prompted', { overlay: title ?? uid, reason });
      return;
    }
    open = false;
    emitClose(reason);
  }

  function keepEditing() {
    discardOpen = false;
    pendingCloseReason = null;
  }

  function discardChanges() {
    discardOpen = false;
    const reason = pendingCloseReason;
    pendingCloseReason = null;
    touched = false;
    if (!reason) return;
    track('form_discard_confirmed', { overlay: title ?? uid, reason });
    open = false;
    emitClose(reason);
  }

  function handleDiscardCancel(event: Event) {
    event.preventDefault();
    keepEditing();
  }

  $effect(() => {
    const el = discardDialogElement;
    if (!el) return;
    if (discardOpen) {
      if (!el.open) {
        el.showModal();
        // `@minion-stack/ui` Button hardcodes its own `data-part="button"`
        // after spreading the caller's rest props, so a `data-part` prop
        // never survives to the DOM — `class` does (Button merges it), so
        // that is what selects the default action here.
        queueMicrotask(() => el.querySelector<HTMLButtonElement>('.discard-keep')?.focus());
      }
    } else if (el.open) {
      el.close();
    }
  });

  $effect(() => {
    const element = dialogElement;
    if (!element) return;

    if (open) {
      // TODO(handoff): reopened mid-exit — cancel the pending close. The CSS
      // exit animation is abandoned for the enter one rather than crossfaded
      // (ponytail: acceptable snap for a sub-250ms open/close/reopen race;
      // upgrade to a crossfade only if this proves visible in practice).
      if (closing) {
        // Reopened mid-exit: the host rebuilt its content, so last session's
        // touched flag must not haunt a blank form.
        closing = false;
        touched = false;
        // Rebuilt content (and WebKit's cancelled close) can leave BODY focused
        // even though this native modal stayed open. Restore an in-panel target
        // only when focus is no longer inside; keep a user's surviving control.
        queueMicrotask(() => {
          if (!open || !element.open || element.contains(document.activeElement)) return;
          const target =
            (initialFocus ? element.querySelector<HTMLElement>(initialFocus) : null) ??
            element.querySelector<HTMLElement>(
              'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
            ) ??
            element.querySelector<HTMLElement>('.dialog-content');
          target?.focus();
        });
      }
      if (!element.open) {
        closeEmitted = false;
        touched = false;
        returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        element.showModal();
        releaseScrollLock = acquireDialogScrollLock();
        if (initialFocus) {
          queueMicrotask(() => element.querySelector<HTMLElement>(initialFocus)?.focus());
        }
      }
    } else if (element.open && !closing) {
      // `bare` has no exit animation, so release its native modal layer immediately.
      if (presentation === 'bare') finishClose();
      else closing = true;
    }
  });

  $effect(() => {
    if (!closing || open || !dialogElement) return;
    let current = true;
    // getAnimations flushes styles after data-closing is applied. The finished
    // promise also rejects on cancellation (including a live motion change),
    // while an empty list covers no animation/zero-duration exit. This effect's
    // cleanup invalidates the old completion before a close/reopen can reuse it.
    const animations = dialogElement.querySelector('.dialog-content')?.getAnimations?.() ?? [];
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (current && closing && !open) finishClose();
    });
    return () => {
      current = false;
    };
  });

  function finishClose() {
    closing = false;
    const element = dialogElement;
    if (element?.open) {
      // Release this closing's state now: the native close event is queued and
      // may arrive after the same dialog has already been opened again.
      releaseModalState();
      element.close();
    }
  }

  function handleCancel(event: Event) {
    event.preventDefault();
    if (dismissible) requestClose('cancel');
  }

  function handleBackdropClick(event: MouseEvent) {
    if (dismissible && event.target === dialogElement) requestClose('backdrop');
  }

  function handleNativeClose() {
    // Ignore a queued close event from an earlier opening.
    if (dialogElement?.open) return;
    releaseModalState();
    if (open) {
      open = false;
      emitClose('programmatic');
    }
  }

  // One floating layer at a time (see `floating-layer.svelte.ts`): registered
  // while OPEN — the <dialog> element itself is always mounted. Covers `Sheet`,
  // `ConfirmDialog` and `Modal`, which all render through this component.
  // Popovers opened from inside the dialog are portalled INTO this element
  // (`portalInLayer`), so tooltips in them stay allowed.
  $effect(() => {
    if (!open || !dialogElement) return;
    return registerLayer(dialogElement);
  });

  onDestroy(() => {
    releaseModalState();
    if (discardDialogElement?.open) discardDialogElement.close();
    if (dialogElement?.open) dialogElement.close();
  });
</script>

<dialog
  bind:this={dialogElement}
  data-component="dialog"
  data-part="positioner"
  data-presentation={presentation}
  data-placement={presentation === 'sheet' ? placement : undefined}
  data-size={size}
  data-variant={variant}
  data-backdrop={backdrop === 'clear' ? 'clear' : undefined}
  data-align={presentation === 'bare' && align === 'top' ? 'top' : undefined}
  data-closing={closing || undefined}
  {role}
  aria-modal="true"
  aria-label={bareName}
  aria-labelledby={bareName ? undefined : accessibleTitleId}
  aria-describedby={accessibleDescriptionId}
  oncancel={handleCancel}
  onclose={handleNativeClose}
  onclick={handleBackdropClick}
  class={`dialog-positioner ${cls}`}
>
  {#if open || closing}
    <section
      data-part="content"
      class="dialog-content"
      tabindex="-1"
      oninputcapture={handleContentChange}
      onchangecapture={handleContentChange}
    >
      {#if presentation !== 'bare' && (header || title || !hideClose)}
        <header data-part="header" class="dialog-header">
          <div class="dialog-heading">
            {#if header}
              {@render header()}
            {:else if title}
              <h2 id={titleId}>{title}</h2>
            {/if}
            {#if description}
              <p id={descriptionId}>{description}</p>
            {/if}
          </div>
          {#if !hideClose}
            <button
              type="button"
              data-part="close-trigger"
              onclick={() => requestClose('close-button')}
              aria-label={m.common_close()}
            >
              <X size={16} aria-hidden="true" />
            </button>
          {/if}
        </header>
      {/if}

      <div data-part="body" class="dialog-body">
        {#if children}{@render children()}{/if}
      </div>

      {#if footer}
        <footer data-part="footer" class="dialog-footer">
          {@render footer()}
        </footer>
      {/if}
    </section>
  {/if}
</dialog>

<!-- Discard-unsaved-changes prompt: a second native <dialog> opened AFTER the
     host's own showModal() so it paints above it in the top layer, without
     importing ConfirmDialog (which imports THIS file). -->
<dialog
  bind:this={discardDialogElement}
  data-component="dialog"
  data-part="discard-positioner"
  data-size="sm"
  aria-labelledby={discardTitleId}
  oncancel={handleDiscardCancel}
  onclick={(event) => {
    if (event.target === discardDialogElement) keepEditing();
  }}
  class="dialog-positioner discard-positioner"
>
  {#if discardOpen}
    <section data-part="content" class="dialog-content">
      <header data-part="header" class="dialog-header">
        <div class="dialog-heading">
          <h2 id={discardTitleId}>{m.dialog_discardTitle()}</h2>
        </div>
      </header>
      <div data-part="body" class="dialog-body">
        <p>{m.dialog_discardMessage()}</p>
      </div>
      <footer data-part="footer" class="dialog-footer">
        <Button variant="danger" class="discard-discard" onclick={discardChanges}>
          {m.dialog_discardConfirm()}
        </Button>
        <Button variant="primary" class="discard-keep" onclick={keepEditing}>
          {m.dialog_discardKeep()}
        </Button>
      </footer>
    </section>
  {/if}
</dialog>

<style>
  .dialog-positioner {
    width: calc(100% - (2 * var(--space-page-gutter, 16px)));
    max-width: min(calc(100% - (2 * var(--space-page-gutter, 16px))), 64rem);
    max-height: calc(100dvh - (2 * var(--space-page-gutter, 16px)));
    margin: auto;
    padding: 0;
    border: 0;
    color: var(--color-text-primary, var(--color-foreground));
    background: transparent;
    overflow: visible;
  }

  .dialog-positioner::backdrop {
    background: color-mix(in srgb, var(--color-canvas, var(--color-bg)) 62%, transparent);
    backdrop-filter: blur(3px);
  }

  .dialog-positioner[data-backdrop='clear']::backdrop {
    background: transparent;
    backdrop-filter: none;
  }

  .dialog-positioner[data-size='sm'] {
    max-width: min(calc(100% - (2 * var(--space-page-gutter, 16px))), 24rem);
  }
  .dialog-positioner[data-size='md'] {
    max-width: min(calc(100% - (2 * var(--space-page-gutter, 16px))), 32rem);
  }
  .dialog-positioner[data-size='lg'] {
    max-width: min(calc(100% - (2 * var(--space-page-gutter, 16px))), 42rem);
  }
  .dialog-positioner[data-size='xl'] {
    max-width: min(calc(100% - (2 * var(--space-page-gutter, 16px))), 56rem);
  }

  /* `bare`: sits where the command palette always sat (below the top edge), and the caller's
     own panel is the surface. */
  .dialog-positioner[data-presentation='bare'][data-align='top'] {
    margin-top: clamp(var(--space-12), 15dvh, 10rem);
  }
  .dialog-positioner[data-presentation='bare'] .dialog-content {
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    overflow: visible;
  }
  .dialog-positioner[data-presentation='bare'] .dialog-body {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0;
  }
  /* Only the caller's surface takes the pointer: a click beside a surface narrower than
     the dialog's width lands on the dialog itself and counts as a click outside. */
  .dialog-positioner[data-presentation='bare'] .dialog-content,
  .dialog-positioner[data-presentation='bare'] .dialog-body {
    pointer-events: none;
  }
  .dialog-positioner[data-presentation='bare'] .dialog-body > :global(*) {
    pointer-events: auto;
  }

  .dialog-content {
    display: flex;
    max-height: inherit;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--color-border-strong, var(--elevation-4-border));
    border-radius: var(--radius-xl);
    outline: none;
    background: var(--color-overlay, var(--elevation-4-bg));
    box-shadow: var(--shadow-overlay, var(--shadow-xl, var(--shadow-lg)));
  }

  .dialog-header,
  .dialog-footer {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-3, 12px);
    padding: var(--space-3, 12px) var(--space-4, 16px);
  }
  .dialog-header {
    border-bottom: 1px solid var(--color-border-subtle, var(--hairline));
  }
  .dialog-footer {
    justify-content: flex-end;
    border-top: 1px solid var(--color-border-subtle, var(--hairline));
  }
  .dialog-heading {
    min-width: 0;
    flex: 1;
  }
  .dialog-heading h2 {
    overflow: hidden;
    font-size: var(--font-size-section-title, 14px);
    line-height: var(--line-height-heading, 20px);
    font-weight: var(--font-weight-semibold, 600);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dialog-heading p {
    margin-top: var(--space-0-5, 2px);
    color: var(--color-text-secondary, var(--color-muted));
    font-size: var(--font-size-caption, 12px);
    line-height: var(--line-height-compact, 16px);
  }
  [data-part='close-trigger'] {
    display: inline-flex;
    width: var(--control-height-md, 32px);
    height: var(--control-height-md, 32px);
    flex: none;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--radius-md);
    color: var(--color-text-secondary, var(--color-muted));
    background: transparent;
    transition:
      color var(--duration-fast, 150ms) var(--ease-standard),
      background-color var(--duration-fast, 150ms) var(--ease-standard);
  }
  [data-part='close-trigger']:hover {
    color: var(--color-text-primary, var(--color-foreground));
    background: color-mix(
      in srgb,
      var(--color-text-primary, var(--color-foreground)) 7%,
      transparent
    );
  }
  [data-part='close-trigger']:focus-visible {
    outline: 2px solid var(--color-focus-ring);
    outline-offset: 2px;
  }
  .dialog-body {
    min-height: 0;
    flex: 1;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: var(--space-4, 16px);
  }

  .dialog-positioner[data-presentation='dialog'][open]:not([data-closing]) .dialog-content {
    animation: dialog-enter var(--duration-normal, 250ms) var(--ease-enter, ease-out);
  }
  .dialog-positioner[data-presentation='dialog'][data-closing] .dialog-content {
    animation: dialog-exit var(--duration-normal, 250ms) var(--ease-exit, ease-in) forwards;
  }

  /* Sheet backdrop + panel: slide in from the placement edge on open, slide
     back out on close. The native dialog stays `[open]` for the whole exit
     animation (see `closing` in the script) so both the panel and the
     `::backdrop` have something to transition. */
  .dialog-positioner[open]:not([data-closing])::backdrop {
    animation: backdrop-fade-in var(--duration-normal, 250ms) var(--ease-standard, ease) forwards;
  }
  .dialog-positioner[data-closing]::backdrop {
    animation: backdrop-fade-out var(--duration-normal, 250ms) var(--ease-exit, ease-in) forwards;
  }

  .dialog-positioner[data-presentation='sheet'][data-placement='left'][open]:not([data-closing])
    .dialog-content {
    animation: sheet-enter-left var(--duration-normal, 250ms) var(--ease-enter, ease-out) forwards;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='left'][data-closing]
    .dialog-content {
    animation: sheet-exit-left var(--duration-normal, 250ms) var(--ease-exit, ease-in) forwards;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='right'][open]:not([data-closing])
    .dialog-content {
    animation: sheet-enter-right var(--duration-normal, 250ms) var(--ease-enter, ease-out) forwards;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='right'][data-closing]
    .dialog-content {
    animation: sheet-exit-right var(--duration-normal, 250ms) var(--ease-exit, ease-in) forwards;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='bottom'][open]:not([data-closing])
    .dialog-content {
    animation: sheet-enter-bottom var(--duration-normal, 250ms) var(--ease-enter, ease-out) forwards;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='bottom'][data-closing]
    .dialog-content {
    animation: sheet-exit-bottom var(--duration-normal, 250ms) var(--ease-exit, ease-in) forwards;
  }

  .dialog-positioner[data-presentation='sheet'] {
    position: fixed;
    width: min(28rem, 100%);
    max-width: 100%;
    height: 100dvh;
    max-height: 100dvh;
    margin: 0;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='right'] {
    inset: 0 0 0 auto;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='left'] {
    inset: 0 auto 0 0;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='bottom'] {
    inset: auto 0 0;
    width: 100%;
    height: auto;
    max-height: min(85dvh, 48rem);
  }
  .dialog-positioner[data-presentation='sheet'] .dialog-content {
    height: 100%;
    max-height: inherit;
    border-radius: 0;
  }
  .dialog-positioner[data-presentation='sheet'][data-placement='bottom'] .dialog-content {
    border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  }

  .dialog-positioner[data-variant='terminal'] .dialog-content,
  .dialog-positioner[data-variant='canvas'] .dialog-content {
    font-family: var(--font-family-mono, var(--font-mono));
  }

  @keyframes dialog-enter {
    from {
      opacity: 0;
      transform: translateY(var(--space-2, 8px)) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
  @keyframes dialog-exit {
    from {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    to {
      opacity: 0;
      transform: translateY(var(--space-2, 8px)) scale(0.98);
    }
  }
  @keyframes backdrop-fade-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @keyframes backdrop-fade-out {
    from {
      opacity: 1;
    }
    to {
      opacity: 0;
    }
  }
  @keyframes sheet-enter-left {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(0);
    }
  }
  @keyframes sheet-exit-left {
    from {
      transform: translateX(0);
    }
    to {
      transform: translateX(-100%);
    }
  }
  @keyframes sheet-enter-right {
    from {
      transform: translateX(100%);
    }
    to {
      transform: translateX(0);
    }
  }
  @keyframes sheet-exit-right {
    from {
      transform: translateX(0);
    }
    to {
      transform: translateX(100%);
    }
  }
  @keyframes sheet-enter-bottom {
    from {
      transform: translateY(100%);
    }
    to {
      transform: translateY(0);
    }
  }
  @keyframes sheet-exit-bottom {
    from {
      transform: translateY(0);
    }
    to {
      transform: translateY(100%);
    }
  }

  @media (max-width: 767.98px) {
    .dialog-positioner[data-presentation='dialog'] {
      width: calc(100% - (2 * var(--space-2, 8px)));
      max-height: calc(100dvh - (2 * var(--space-2, 8px)));
    }
    .dialog-header,
    .dialog-footer,
    .dialog-body {
      padding-left: var(--space-4, 16px);
      padding-right: var(--space-4, 16px);
    }
    [data-part='close-trigger'] {
      width: var(--control-height-touch, 44px);
      height: var(--control-height-touch, 44px);
    }
  }

  /* No local `prefers-reduced-motion` override: every animation above times
     off `--duration-normal`/`--ease-*`, which the design-tokens package
     itself zeroes under reduced motion, and app.css's sitewide near-zero
     animation-duration override (see the "Reduced motion" rule there) backs
     that up. Exit completion is owned by the animation-settlement effect
     above, independently of these shared motion timings. */
</style>
