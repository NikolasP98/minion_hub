// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import NumberInput from './NumberInput.svelte';
import NumberInputDraftFixture from './_test/NumberInputDraftFixture.svelte';

afterEach(() => cleanup());

function field(props: Record<string, unknown> = {}) {
  const onValueChange = vi.fn();
  render(NumberInput, {
    props: { engine: 'zag', label: 'Rounds', value: 3, onValueChange, ...props },
  });
  const input = screen.getByRole('spinbutton', { name: 'Rounds' });
  // Zag reads keys and typing only in its focused state, as in a browser.
  input.focus();
  return { onValueChange, input };
}

describe('NumberInput with the explicit Zag engine', () => {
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

describe('NumberInput native delegation', () => {
  it('keeps the same focused controlled node through an unset parent reset', async () => {
    const view = render(NumberInput, {
      props: { label: 'Count', binding: 'controlled', nativeValue: '1.1' },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    input.focus();
    for (const value of [undefined, '2.40']) {
      await view.rerender({ nativeValue: value });
      expect(screen.getByRole('spinbutton', { name: 'Count' })).toBe(input);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(value ?? '');
    }
  });

  it('keeps the controlled callbacks and the same focused node when initially unset', async () => {
    const oninput = vi.fn();
    const onValueChange = vi.fn();
    const view = render(NumberInput, {
      props: { label: 'Count', binding: 'controlled', oninput, onValueChange },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    input.focus();
    await fireEvent.input(input, { target: { value: '1' } });
    expect(oninput).toHaveBeenCalledOnce();
    expect(onValueChange.mock.calls).toEqual([[1]]);
    await view.rerender({ nativeValue: '1' });
    expect(screen.getByRole('spinbutton', { name: 'Count' })).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it('writes numeric edits to the same parent draft even after an unset reset', async () => {
    const view = render(NumberInputDraftFixture, { props: { seed: '1.1' } });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Draft' });
    input.focus();
    await view.rerender({ seed: undefined });
    expect(screen.getByTestId('draft').textContent).toBe('undefined:');
    await fireEvent.input(input, { target: { value: '22' } });
    expect(screen.getByRole('spinbutton', { name: 'Draft' })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(screen.getByTestId('draft').textContent).toBe('number:22');
  });

  it('reconciles a controlled empty string without writing to the DOM', async () => {
    const view = render(NumberInput, {
      props: { label: 'Count', binding: 'controlled', nativeValue: 1 },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    // A native number also reports an empty value during an incomplete exponent.
    // Check that reconciling the controlled state doesn't reassign that value.
    input.value = '';
    const write = vi.spyOn(input, 'value', 'set');
    try {
      await view.rerender({ nativeValue: '' });
      expect(write).not.toHaveBeenCalled();
      await view.rerender({ nativeValue: 100 });
      expect(input.valueAsNumber).toBe(100);
    } finally {
      write.mockRestore();
    }
  });

  it('reconciles controlled numeric null with a DOM write before caching the unset value', async () => {
    const view = render(NumberInput, {
      props: { label: 'Count', binding: 'controlled', nativeValue: 1 },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    input.value = '';
    const write = vi.spyOn(input, 'value', 'set');
    try {
      // The empty DOM value does not distinguish an empty editor from an
      // incomplete exponent. This mounted test checks the writes. The trusted
      // browser replay checks how these writes affect actual keystrokes.
      await view.rerender({ nativeValue: null });
      expect(write.mock.calls).toEqual([['']]);
      await view.rerender({ nativeValue: undefined });
      expect(write.mock.calls).toEqual([['']]);
    } finally {
      write.mockRestore();
    }
  });

  it('preserves native descriptions and invalid metadata unless wrapper invalidity overrides it', async () => {
    const view = render(NumberInput, {
      props: { label: 'Count', 'aria-describedby': 'hint', 'aria-invalid': 'grammar' },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    expect(input.getAttribute('aria-describedby')).toBe('hint');
    expect(input.getAttribute('aria-invalid')).toBe('grammar');
    await view.rerender({ invalid: true, 'aria-invalid': 'false' });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await view.rerender({ invalid: false });
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });

  it('uses the native numeric engine and its validation attributes by default', () => {
    render(NumberInput, { props: { label: 'Rate', value: 1.14, min: 1.05, max: 2.07, step: 0.1 } });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Rate' });
    expect(input.type).toBe('number');
    expect(input.min).toBe('1.05');
    expect(input.max).toBe('2.07');
    expect(input.step).toBe('0.1');
    expect(input.validity.stepMismatch).toBe(true);
    expect(input.getAttribute('aria-roledescription')).toBeNull();
  });

  it('does not prevent native beforeinput and keeps numeric/null binding semantics', async () => {
    const change = vi.fn();
    render(NumberInput, {
      props: { label: 'Quantity', value: 1, step: 'any', onValueChange: change },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Quantity' });
    expect(input.step).toBe('any');
    const event = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: 'e',
    });
    expect(input.dispatchEvent(event)).toBe(true);
    // Check the binding contract, not browser typing. Trusted typing and paste
    // are qualified separately with the S7 browser fixtures.
    await fireEvent.input(input, { target: { value: '1e2' } });
    expect(change).toHaveBeenLastCalledWith(100);
    await fireEvent.input(input, { target: { value: '' } });
    expect(change).toHaveBeenLastCalledWith(null);
  });

  it('passes the incumbent native input event to controlled callers without rewriting its value', async () => {
    const observed = vi.fn();
    render(NumberInput, {
      props: {
        label: 'Count',
        binding: 'controlled',
        nativeValue: 1,
        oninput: (event) => observed(event.currentTarget.value),
      },
    });
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count' });
    await fireEvent.input(input, { target: { value: '1e2' } });
    expect(observed).toHaveBeenLastCalledWith('1e2');
  });
});
