// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { checkAccessibleName } from './accessible-name';
import Popover from './Popover.svelte';
import ProgressBar from './ProgressBar.svelte';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const text = (s: string) => createRawSnippet(() => ({ render: () => `<span>${s}</span>` }));

describe('checkAccessibleName', () => {
  it('reports a name that is missing, empty or blank', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(checkAccessibleName('Popover', { label: '', labelledBy: undefined })).toBe(false);
    expect(checkAccessibleName('Combobox', { label: '  ', labelledBy: '', ariaLabel: '' })).toBe(
      false,
    );
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls[0][0]).toContain('[Popover] has no accessible name');
  });

  it('accepts any one non-blank name, or a snippet label', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(checkAccessibleName('Popover', { label: '', labelledBy: 'filters' })).toBe(true);
    expect(checkAccessibleName('ProgressBar', { label: text('Syncing'), ariaLabel: '' })).toBe(
      true,
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('runs in the mounted components', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(Popover, { props: { label: '', trigger: text('…'), children: text('Panel') } });
    render(ProgressBar, { props: { value: 40, ariaLabel: '' } });
    expect(error.mock.calls.map((c) => String(c[0]).split(']')[0])).toEqual([
      '[Popover',
      '[ProgressBar',
    ]);
    error.mockClear();
    render(Popover, { props: { label: 'More options', trigger: text('…'), children: text('P') } });
    expect(error).not.toHaveBeenCalled();
  });
});
