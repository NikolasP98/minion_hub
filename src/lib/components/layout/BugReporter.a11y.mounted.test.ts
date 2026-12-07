// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { assertPattern } from '$lib/a11y/assert-pattern';
import { bugReporter, cancelReport } from '$lib/state/ui/bug-reporter.svelte';
import BugReporter from './BugReporter.svelte';

vi.hoisted(() => vi.stubGlobal('__APP_VERSION__', '0.0.0-test'));
afterAll(() => vi.unstubAllGlobals());

afterEach(() => {
  cleanup();
  cancelReport();
});

it('focuses the fresh restore button when Escape minimizes a reopened draft', async () => {
  bugReporter.phase = 'minimized';
  bugReporter.comment = 'Keep this draft';
  render(BugReporter);
  const opener = screen.getByRole('button', { name: 'Restore bug report' });
  opener.focus();
  await fireEvent.click(opener);
  await tick();

  const report = screen.getByRole('dialog', { name: 'Report a Bug' });
  expect(report.getAttribute('aria-modal')).toBe('false');
  // The non-modal window replaces its opener with a fresh restore button.
  await assertPattern(report, 'dialog', { skip: ['modal', 'focus-return'] });
  const restore = screen.getByRole('button', { name: 'Restore bug report' });
  expect(restore).not.toBe(opener);
  expect(document.activeElement).toBe(restore);
  expect(bugReporter.comment).toBe('Keep this draft');
});
