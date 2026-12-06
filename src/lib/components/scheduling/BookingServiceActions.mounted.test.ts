// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertPattern } from '$lib/a11y/assert-pattern';
import BookingServiceActions from './BookingServiceActions.svelte';

afterEach(cleanup);

function mount(
  overrides: Partial<{
    busy: boolean;
    first: boolean;
    last: boolean;
    onlyService: boolean;
    removeBlocked: boolean;
  }> = {},
) {
  const onreorder = vi.fn();
  const onseparate = vi.fn();
  const onremove = vi.fn();
  render(BookingServiceActions, {
    service: 'Hydrafacial',
    busy: false,
    first: false,
    last: false,
    onlyService: false,
    removeBlocked: false,
    onreorder,
    onseparate,
    onremove,
    ...overrides,
  });
  const opener = screen.getByRole('button', { name: 'Actions for Hydrafacial' });
  return { opener, onreorder, onseparate, onremove };
}

async function open(opener: HTMLElement) {
  opener.focus();
  await fireEvent.click(opener);
  const menu = await screen.findByRole('menu', { name: 'Actions for Hydrafacial' });
  await waitFor(() => expect(document.activeElement).toBe(menu));
  return menu;
}

describe('booking service actions', () => {
  it('follows the menu pattern and returns focus to its named card trigger', async () => {
    const { opener } = mount();
    await assertPattern(await open(opener), 'menu', { opener });
  });

  it.each([false, true])('closes without canceling native Tab (shift=%s)', async (shiftKey) => {
    const { opener } = mount();
    const menu = await open(opener);
    const tab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey,
      bubbles: true,
      cancelable: true,
    });
    menu.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it.each([
    ['Move up', 'onreorder', [-1]],
    ['Move down', 'onreorder', [1]],
    ['Separate into its own appointment', 'onseparate', []],
    ['Remove', 'onremove', []],
  ] as const)('routes %s to %s', async (name, callback, args) => {
    const actions = mount();
    await open(actions.opener);
    const item = screen.getByRole('menuitem', { name });
    await fireEvent.pointerDown(item, { pointerType: 'touch' });
    await fireEvent.click(item);
    await waitFor(() => expect(actions[callback]).toHaveBeenCalledExactlyOnceWith(...args));
  });

  it('keeps unavailable actions disabled and explains a blocked removal', async () => {
    const actions = mount({ first: true, last: true, onlyService: true, removeBlocked: true });
    await open(actions.opener);
    for (const name of [
      'Move up',
      'Move down',
      'Separate into its own appointment',
      /Remove.*Already paid/,
    ]) {
      const item = screen.getByRole('menuitem', { name });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      await fireEvent.pointerDown(item, { pointerType: 'touch' });
      await fireEvent.click(item);
    }
    expect(actions.onreorder).not.toHaveBeenCalled();
    expect(actions.onseparate).not.toHaveBeenCalled();
    expect(actions.onremove).not.toHaveBeenCalled();
  });
});
