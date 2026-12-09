// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { assertPattern } from '$lib/a11y/assert-pattern';
import * as m from '$lib/paraglide/messages';
import DateInput from './DateInput.svelte';
import TimeInput from './TimeInput.svelte';

afterEach(() => cleanup());

describe('date and time inputs', () => {
  it('keeps local date-time strings, native bounds, and forwarded input events', async () => {
    const oninput = vi.fn();
    const onValueChange = vi.fn();
    render(DateInput, {
      props: {
        label: 'Appointment',
        kind: 'datetime-local',
        value: '2026-12-06T09:30',
        min: '2026-12-06T09:00',
        oninput,
        onValueChange,
      },
    });
    const input = screen.getByLabelText('Appointment') as HTMLInputElement;
    expect(input.type).toBe('datetime-local');
    expect(input.value).toBe('2026-12-06T09:30');
    expect(input.min).toBe('2026-12-06T09:00');
    await fireEvent.input(input, { target: { value: '2026-12-06T09:45' } });
    expect(oninput).toHaveBeenCalledOnce();
    expect(onValueChange).toHaveBeenCalledWith('2026-12-06T09:45');
  });

  it('keeps the named native time input and its step in seconds', () => {
    render(TimeInput, {
      props: { ariaLabel: 'Start time', value: '09:30', min: '09:00', step: 900, readonly: true },
    });
    const input = screen.getByLabelText('Start time') as HTMLInputElement;
    expect(input.type).toBe('time');
    expect(input.value).toBe('09:30');
    expect(input.min).toBe('09:00');
    expect(input.step).toBe('900');
    expect(input.readOnly).toBe(true);
  });

  it('forwards time edits and blur, then reflects controlled value and disabled updates', async () => {
    const oninput = vi.fn();
    const onblur = vi.fn();
    const view = render(TimeInput, {
      props: {
        label: 'Start time',
        value: '09:30',
        min: '09:00',
        max: '18:00',
        step: 900,
        oninput,
        onblur,
      },
    });
    const input = view.getByLabelText('Start time') as HTMLInputElement;
    expect(input.max).toBe('18:00');
    input.focus();
    await fireEvent.input(input, { target: { value: '09:45' } });
    await fireEvent.blur(input);
    expect(input.value).toBe('09:45');
    expect(oninput).toHaveBeenCalledOnce();
    expect(onblur).toHaveBeenCalledOnce();
    await view.rerender({ value: '', disabled: true });
    expect(input.value).toBe('');
    expect(input.disabled).toBe(true);
  });

  it('names the optional day grid and selects the next day with ArrowRight and Enter', async () => {
    const onValueChange = vi.fn();
    render(DateInput, {
      props: {
        label: 'Appointment date',
        value: '2026-12-09',
        picker: 'calendar',
        min: '2026-12-01',
        onValueChange,
      },
    });
    const opener = screen.getByRole('button', { name: m.date_input_calendar() });
    opener.focus();
    await fireEvent.click(opener);
    const grid = await screen.findByRole('grid', { name: /December 2026/i });
    const selected = grid.querySelector<HTMLButtonElement>('button[data-value="2026-12-09"]')!;
    await waitFor(() => expect(document.activeElement).toBe(selected));
    // Zag hides the weekday headings from assistive tech because each day
    // button already announces the full date including its weekday.
    expect(grid.querySelectorAll('thead th')).toHaveLength(7);
    // The generic grid harness starts from Ctrl+Home/End; the calendar keeps a
    // date anchor and Home/End move by week instead. Exercise real calendar keys below.
    await assertPattern(grid, 'grid', {
      skip: [
        'key-ctrl-end',
        'key-ctrl-home',
        'key-right',
        'key-left',
        'key-down',
        'key-up',
        'key-end',
        'key-home',
      ],
      press: async () => {},
    });
    selected.focus();
    await fireEvent.keyDown(selected, { key: 'ArrowRight' });
    const next = grid.querySelector<HTMLButtonElement>('button[data-value="2026-12-10"]')!;
    await waitFor(() => expect(document.activeElement).toBe(next));
    await fireEvent.keyDown(next, { key: 'Enter' });
    await waitFor(() => expect(onValueChange).toHaveBeenCalledWith('2026-12-10'));
    expect((screen.getByLabelText('Appointment date') as HTMLInputElement).value).toBe(
      '2026-12-10',
    );
    expect(opener.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens on a bounded day when empty, and follows the parent when reopened', async () => {
    const onValueChange = vi.fn();
    const view = render(DateInput, {
      props: {
        label: 'Appointment date',
        value: '',
        picker: 'calendar',
        min: '2027-02-05',
        max: '2027-02-09',
        onValueChange,
      },
    });
    const input = view.getByLabelText('Appointment date') as HTMLInputElement;
    const opener = view.getByRole('button', { name: m.date_input_calendar() });
    expect(input.value).toBe('');
    await fireEvent.click(opener);
    const grid = await view.findByRole('grid', { name: /February 2027/i });
    const day = (value: string) =>
      grid.querySelector<HTMLButtonElement>(`button[data-value="${value}"]`)!;
    await waitFor(() => expect(document.activeElement).toBe(day('2027-02-05')));
    expect(day('2027-02-04').getAttribute('aria-disabled')).toBe('true');
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(input.value).toBe('');
    expect(onValueChange).not.toHaveBeenCalled();

    await view.rerender({ value: '2027-02-08' });
    expect(input.value).toBe('2027-02-08');
    await fireEvent.click(opener);
    await waitFor(() => expect(document.activeElement).toBe(day('2027-02-08')));
    expect(onValueChange).not.toHaveBeenCalled();
    await fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await waitFor(() => expect(opener.getAttribute('aria-expanded')).toBe('false'));
    expect(onValueChange).not.toHaveBeenCalled();
    await view.rerender({ value: '', disabled: true });
    expect(input.value).toBe('');
    expect(input.disabled).toBe(true);
    expect((opener as HTMLButtonElement).disabled).toBe(true);
  });
});
