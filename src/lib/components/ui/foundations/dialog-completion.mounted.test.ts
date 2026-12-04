// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import Dialog from './Dialog.svelte';
import { acquireDialogScrollLock } from './dialog-scroll-lock';

const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
afterEach(() => {
  cleanup();
  if (descriptor) Object.defineProperty(Element.prototype, 'getAnimations', descriptor);
  else Reflect.deleteProperty(Element.prototype, 'getAnimations');
  document.body.replaceChildren();
});
async function settle() {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
}
function animations(finished: Promise<unknown>[]) {
  Object.defineProperty(Element.prototype, 'getAnimations', {
    configurable: true,
    value: () => finished.map((promise) => ({ finished: promise })),
  });
}
function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('Dialog exit completion (real browser lifecycle is also tested in modern-web-five)', () => {
  it('closes natively without animation events when no animation exists', async () => {
    animations([]);
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const view = render(Dialog, { open: true, title: 'Synthetic dialog' });
    await settle();
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog.open).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    await view.rerender({ open: false });
    await settle();
    expect(dialog.open).toBe(false);
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(opener);
  });

  it('completes cancellation while preserving another scroll-lock owner', async () => {
    const exit = deferred();
    animations([exit.promise]);
    const releaseOther = acquireDialogScrollLock();
    try {
      const view = render(Dialog, { open: true, title: 'Synthetic dialog' });
      await settle();
      const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
      await view.rerender({ open: false });
      await settle();
      expect(dialog.open).toBe(true);
      exit.reject(new Error('Browser cancelled the exit animation'));
      await settle();
      expect(dialog.open).toBe(false);
      expect(document.body.style.overflow).toBe('hidden');
    } finally {
      releaseOther();
    }
    expect(document.body.style.overflow).toBe('');
  });

  it('ignores completion belonging to a previous close after reopening', async () => {
    const exit = deferred();
    animations([exit.promise]);
    const view = render(Dialog, { open: true, title: 'Synthetic dialog' });
    await settle();
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    await view.rerender({ open: false });
    await settle();
    // WebKit can clear focus when a close is interrupted, while :modal remains.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await view.rerender({ open: true });
    await settle();
    expect(dialog.contains(document.activeElement)).toBe(true);
    exit.resolve();
    await settle();
    expect(dialog.open).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    animations([]);
    await view.rerender({ open: false });
    await settle();
    expect(dialog.open).toBe(false);
    expect(document.body.style.overflow).toBe('');
  });
});
