// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import { cleanup, render, screen } from '@testing-library/svelte';

vi.mock('$app/state', async () => {
  const { stalePeekHarness: h } = await import('./testing/stale-peek-harness.svelte');
  return {
    page: {
      data: {
        user: { id: 'actor' },
        activeOrgId: 'org',
        roleSimulation: { generation: 'initial' },
      },
      get state() {
        return { peek: h.peek };
      },
      url: new URL('http://localhost/es/crm'),
    },
    updated: {
      get current() {
        return h.updated;
      },
    },
  };
});
vi.mock('./peek-registry', () => ({
  resolvePeekPage: () => async () => ({
    default: (await import('./testing/PeekAuthorityPage.svelte')).default,
  }),
}));
const { stalePeekHarness: h } = await import('./testing/stale-peek-harness.svelte');
const { currentPeekAuthorityKey } = await import('./peek.svelte');
const { default: RecordPeek } = await import('./RecordPeek.svelte');

const entry = (id: string) => ({
  href: `/crm/${id}`,
  mode: 'tray' as const,
  data: { title: `Record ${id}`, secret: `draft ${id}` },
  authorityKey: currentPeekAuthorityKey()!,
});

let location: { href: string };
beforeEach(() => {
  h.peek = undefined;
  h.updated = false;
  location = { href: 'http://localhost/es/crm' };
  vi.stubGlobal('location', location);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('after a deploy, Back into another peek entry loads it fully, keeping the open peek until unload', async () => {
  h.peek = entry('b');
  render(RecordPeek);
  expect(await screen.findByText('draft b')).toBeTruthy();

  // A newer build is detected while B is open: B stays, nothing navigates.
  h.updated = true;
  flushSync();
  expect(screen.getByText('draft b')).toBeTruthy();
  expect(location.href).toBe('http://localhost/es/crm');

  // Back / closing B lands on A's history entry (shallow popstate: no navigation).
  h.peek = entry('a');
  flushSync();
  expect(location.href).toMatch(/\/crm\/a$/);
  expect(screen.queryByText('draft a')).toBeNull();
  expect(screen.getByText('draft b')).toBeTruthy();
});

it('renders a history peek normally while the build is current', async () => {
  h.peek = entry('b');
  render(RecordPeek);
  expect(await screen.findByText('draft b')).toBeTruthy();
  h.peek = entry('a');
  flushSync();
  expect(await screen.findByText('draft a')).toBeTruthy();
  expect(location.href).toBe('http://localhost/es/crm');
});
