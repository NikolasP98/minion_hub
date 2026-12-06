// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import NumberInput from './NumberInput.svelte';

afterEach(() => cleanup());

function field(props: Record<string, unknown> = {}) {
  const onValueChange = vi.fn();
  render(NumberInput, { props: { label: 'Rounds', value: 3, onValueChange, ...props } });
  const input = screen.getByRole('spinbutton', { name: 'Rounds' });
  // Zag reads keys and typing only in its focused state, as in a browser.
  input.focus();
  return { onValueChange, input };
}

describe('NumberInput', () => {
  it('is a named spinbutton showing the bound number', () => {
    const { input } = field({ min: 1, max: 10 });
    expect((input as HTMLInputElement).value).toBe('3');
    expect(input.getAttribute('aria-valuenow')).toBe('3');
    expect(input.getAttribute('aria-valuemax')).toBe('10');
  });

  it('names the input from labelledBy / ariaLabel when there is no visible label', () => {
    render(NumberInput, { props: { ariaLabel: 'Quantity', value: 1 } });
    expect(screen.getByRole('spinbutton', { name: 'Quantity' })).toBeTruthy();
    expect(screen.queryByText('Quantity')).toBeNull();
  });

  it('steps with Arrow Up / Arrow Down', async () => {
    const { input, onValueChange } = field({ step: 2 });
    await fireEvent.keyDown(input, { key: 'ArrowUp' });
    await waitFor(() => expect(onValueChange).toHaveBeenLastCalledWith(5));
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(onValueChange).toHaveBeenLastCalledWith(3));
  });

  it('reports typed numbers, and null for an empty field', async () => {
    const { input, onValueChange } = field();
    await fireEvent.input(input, { target: { value: '12.5' } });
    expect(onValueChange).toHaveBeenLastCalledWith(12.5);
    await fireEvent.input(input, { target: { value: '' } });
    expect(onValueChange).toHaveBeenLastCalledWith(null);
  });

  it('steps ten times with Page Up / Page Down and jumps to explicit bounds with Home / End', async () => {
    const { input, onValueChange } = field({ min: 0, max: 100, step: 0.25 });
    for (const [key, value] of [
      ['PageUp', 5.5],
      ['PageDown', 3],
      ['Home', 0],
      ['End', 100],
    ] as const) {
      await fireEvent.keyDown(input, { key });
      await waitFor(() => expect(onValueChange).toHaveBeenLastCalledWith(value));
    }
  });

  it('keeps Home / End as text navigation when the corresponding bounds are absent', async () => {
    const { input, onValueChange } = field();
    expect(await fireEvent.keyDown(input, { key: 'Home' })).toBe(true);
    expect(await fireEvent.keyDown(input, { key: 'End' })).toBe(true);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('commits a keyboard edit once, without committing an unchanged blur', async () => {
    const onValueCommit = vi.fn();
    const { input } = field({ onValueCommit });
    input.blur();
    expect(onValueCommit).not.toHaveBeenCalled();
    input.focus();
    await fireEvent.keyDown(input, { key: 'ArrowUp' });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(onValueCommit).toHaveBeenCalledWith(4);
    input.blur();
    expect(onValueCommit).toHaveBeenCalledTimes(1);
  });

  it('keeps an out-of-range value as typed and marks it invalid, like a native field', async () => {
    const { input } = field({ min: 1, max: 10 });
    await fireEvent.input(input, { target: { value: '12' } });
    await fireEvent.blur(input);
    await waitFor(() => expect(input.getAttribute('aria-invalid')).toBe('true'));
    expect((input as HTMLInputElement).value).toBe('12');
  });
});
