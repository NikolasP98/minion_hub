// @vitest-environment happy-dom
/** SelectableList, MorphPanel and StepTrail: the contracts their hosts rely on. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRawSnippet } from 'svelte';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { assertPattern } from '$lib/a11y/assert-pattern';
import MorphPanel from './MorphPanel.svelte';
import SelectableList from './SelectableList.svelte';
import StepTrail, { type StepTrailItem } from './StepTrail.svelte';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, 'animate');
});
const html = (text: string) => createRawSnippet(() => ({ render: () => `<span>${text}</span>` }));

describe('SelectableList', () => {
  type Item = { id: string; name: string };
  const items: Item[] = [
    { id: 'a', name: 'Ana' },
    { id: 'b', name: 'Bea' },
    { id: 'c', name: 'Caro' },
  ];
  const props = (over: Record<string, unknown> = {}) => ({
    label: 'Clients',
    items,
    getKey: (i: Item) => i.id,
    onselect: vi.fn(),
    item: createRawSnippet<[Item, { selected: boolean }]>((i) => ({
      render: () => `<span>${i().name}</span>`,
    })),
    ...over,
  });

  it('keeps the listbox contract', async () => {
    const { container } = render(SelectableList<Item>, props({ selected: 'b' }));
    await assertPattern(container, 'listbox');
  });

  it('arrows only move; Enter, Space and a click select', async () => {
    const p = props();
    render(SelectableList<Item>, p);
    const [a, b] = screen.getAllByRole('option');
    a.focus();
    await fireEvent.keyDown(a, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(b);
    expect(p.onselect).not.toHaveBeenCalled();
    await fireEvent.keyDown(b, { key: 'Enter' });
    await fireEvent.keyDown(b, { key: ' ' });
    await fireEvent.click(a);
    expect(p.onselect.mock.calls.map(([i]) => i.id)).toEqual(['b', 'b', 'a']);
  });

  it('is one tab stop: the selected row, and never a row that is gone', async () => {
    const p = props({ selected: 'b' });
    const view = render(SelectableList<Item>, p);
    const stops = () =>
      screen
        .getAllByRole('option')
        .filter((o) => o.tabIndex === 0)
        .map((o) => o.dataset.key);
    expect(stops()).toEqual(['b']);
    screen.getAllByRole('option')[2].focus();
    await view.rerender({ ...p, items: items.slice(0, 2) });
    expect(stops()).toEqual(['b']);
  });

  it('says why it is empty', () => {
    render(SelectableList<Item>, props({ items: [], empty: html('Nobody that day') }));
    expect(screen.getByText('Nobody that day')).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('MorphPanel', () => {
  const props = { base: html('Calendar'), children: html('Details'), onclosed: vi.fn() };

  it('without motion, swaps at once and keeps the base mounted and inert', async () => {
    const onclosed = vi.fn();
    const view = render(MorphPanel, { ...props, onclosed, open: false });
    expect(screen.queryByText('Details')).toBeNull();
    await view.rerender({ open: true });
    expect(screen.getByText('Details')).toBeTruthy();
    expect(screen.getByText('Calendar').closest('[inert]')).not.toBeNull();
    await view.rerender({ open: false });
    expect(screen.queryByText('Details')).toBeNull();
    expect(screen.getByText('Calendar').closest('[inert]')).toBeNull();
    expect(onclosed).toHaveBeenCalledOnce();
  });

  it('a change of mind turns the running motion around instead of starting another', async () => {
    const motion = {
      updatePlaybackRate: vi.fn(),
      play: vi.fn(),
      cancel: vi.fn(),
      onfinish: null as (() => void) | null,
    };
    const animate = vi.fn(() => motion);
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    const real = getComputedStyle;
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((el) => {
      const style = real(el);
      const read = style.getPropertyValue.bind(style);
      style.getPropertyValue = (name) => (name === '--duration-slow' ? '300ms' : read(name));
      return style;
    });
    const onclosed = vi.fn();
    const view = render(MorphPanel, { ...props, onclosed, open: false });
    await view.rerender({ open: true });
    expect(animate).toHaveBeenCalledOnce();
    await view.rerender({ open: false });
    expect(animate).toHaveBeenCalledOnce();
    expect(motion.updatePlaybackRate).toHaveBeenLastCalledWith(-1);
    expect(screen.getByText('Details')).toBeTruthy();
    motion.onfinish?.();
    expect(onclosed).toHaveBeenCalledOnce();
  });
});

describe('StepTrail', () => {
  const steps: StepTrailItem[] = [
    { id: 'confirm', title: 'Confirmed', state: 'done', openable: false },
    { id: 'charge', title: 'Charge', state: 'current', summary: 'S/ 850.00 to pay' },
    { id: 'receipt', title: 'Receipt', state: 'upcoming', openable: false },
  ];
  const content = createRawSnippet<[StepTrailItem]>((s) => ({
    render: () => `<span>Inside ${s().id}</span>`,
  }));

  it('marks the current step, says each state in words and opens one step', async () => {
    const ontoggle = vi.fn();
    render(StepTrail, { label: 'Steps', steps, open: 'charge', ontoggle, content });
    const [confirm, charge, receipt] = screen.getAllByRole('listitem');
    expect(charge.getAttribute('aria-current')).toBe('step');
    expect(confirm.getAttribute('aria-current')).toBeNull();
    expect(confirm.textContent).toContain('Done');
    expect(receipt.textContent).toContain('Later');
    expect(screen.getByText('Inside charge')).toBeTruthy();
    // Only a step with something inside is a control.
    const head = screen.getByRole('button');
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(head.getAttribute('aria-controls')!)?.textContent).toContain(
      'Inside charge',
    );
    await fireEvent.click(head);
    expect(ontoggle).toHaveBeenCalledWith('charge');
  });
});
