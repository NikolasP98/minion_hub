// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { debugState, setSessionSteppedBuildEnabled } from '$lib/state/debug';
import { page } from '../../../../../../tests/fixtures/pending-submission/page.svelte';
import DebugPage from './+page.svelte';

vi.mock(
  '$app/state',
  () => import('../../../../../../tests/fixtures/pending-submission/page.svelte'),
);
vi.mock('$lib/services/gateway.svelte', () => ({
  debugSetSteppedBuild: vi.fn(),
  debugSkipAll: vi.fn(),
  debugStepContinue: vi.fn(),
}));

afterEach(cleanup);

it('renders an uncached Telegram debug session while WhatsApp is off and reacts to new state', async () => {
  const sessionKey = 'agent:qa:telegram:direct:qa';
  page.url = new URL(`http://localhost/sessions/${sessionKey}/debug`);
  page.params = { sessionKey };
  page.data = { ...page.data, whatsappEnabled: false } as typeof page.data;

  expect(debugState.sessions[sessionKey]).toBeUndefined();
  render(DebugPage);

  expect(screen.getByRole('heading', { name: 'Stepped build debug' }).textContent).toBe(
    'Stepped build debug',
  );
  const control = screen.getByRole('switch', { name: 'Stepped build' });
  expect(control.getAttribute('aria-checked')).toBe('false');
  expect(debugState.sessions[sessionKey]).toBeUndefined();

  setSessionSteppedBuildEnabled(sessionKey, true);
  await tick();
  expect(control.getAttribute('aria-checked')).toBe('true');
});
