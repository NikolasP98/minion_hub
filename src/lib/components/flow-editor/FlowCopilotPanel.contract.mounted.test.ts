// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import FlowCopilotPanel from './FlowCopilotPanel.svelte';
import type { FlowProposal } from '$lib/flows/editor-scope';

// Display-only child and telemetry are outside the panel interaction contract.
vi.mock('$lib/components/chat/ChatMessage.svelte', () => ({ default: () => {} }));
vi.mock('$lib/access/premium', () => ({ isPremiumRequired: () => false }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('awaits the originating proposal callback, retains refusal, and clears only after acceptance', async () => {
  const model = Promise.withResolvers<Response>();
  const refused = Promise.withResolvers<boolean>();
  const accepted = Promise.withResolvers<boolean>();
  const generate = vi.fn(() => model.promise);
  vi.stubGlobal('fetch', generate);
  const original = vi
    .fn<(value: FlowProposal) => Promise<boolean>>()
    .mockReturnValueOnce(refused.promise)
    .mockReturnValueOnce(accepted.promise);
  const replacement = vi.fn(async () => true);
  const preview = vi.fn(() => true);
  const graph: FlowProposal['flow'] = {
    nodes: [
      {
        id: 'draft-1',
        type: 'promptBox',
        position: { x: 8, y: 12 },
        data: { label: 'Source', value: 'original input' },
      },
      {
        id: 'draft-2',
        type: 'promptBox',
        position: { x: 40, y: 12 },
        data: { label: 'Target', value: 'original output' },
      },
    ],
    edges: [
      {
        id: 'draft-edge',
        source: 'draft-1',
        sourceHandle: 'out',
        target: 'draft-2',
        targetHandle: 'in',
        type: 'flow',
      },
    ],
  };
  const originalValue = { flow: graph, baseUpdatedAt: 41 };

  const ui = render(FlowCopilotPanel, {
    props: {
      flowId: 'fixture-flow',
      headers: {
        'content-type': 'application/json',
        'x-hub-flow-org': 'alpha',
        'x-hub-flow-actor': 'alice',
      },
      onpreview: preview,
      onapply: original,
      onreject: vi.fn(),
    },
  });
  await fireEvent.input(ui.getByRole('textbox'), { target: { value: 'Build a proposal' } });
  await fireEvent.click(ui.getByRole('button', { name: 'Send' }));
  expect(generate).toHaveBeenCalledWith(
    '/api/flows/fixture-flow/copilot',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'x-hub-flow-org': 'alpha', 'x-hub-flow-actor': 'alice' }),
    }),
  );

  expect(ui.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect((ui.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
  expect(preview).not.toHaveBeenCalled();

  // Keep the panel mounted while the prop changes. The real page owns navigation
  // and permission guards, which are covered separately by the mounted PGlite suite.
  await ui.rerender({ onapply: replacement });
  model.resolve(
    Response.json({
      message: 'Please review the source graph.',
      proposedFlow: graph,
      baseUpdatedAt: 41,
      validation: { ok: false, issues: ['fixture validation warning'] },
    }),
  );
  expect(await ui.findByText(/proposal has validation warnings/i)).toBeTruthy();
  const applyButton = () => ui.getByRole('button', { name: 'Apply changes' }) as HTMLButtonElement;
  const discardButton = () => ui.getByRole('button', { name: 'Discard' }) as HTMLButtonElement;
  expect(preview).toHaveBeenCalledExactlyOnceWith(originalValue);

  await fireEvent.click(applyButton());
  expect(original).toHaveBeenNthCalledWith(1, originalValue);
  expect(replacement).not.toHaveBeenCalled();
  // A promise is truthy. Without the await this proposal would already be gone.
  expect(applyButton().disabled).toBe(true);
  expect(discardButton().disabled).toBe(true);

  refused.resolve(false);
  await waitFor(() => expect(applyButton().disabled).toBe(false));
  expect(discardButton().disabled).toBe(false);
  expect(ui.getByText(/proposal has validation warnings/i)).toBeTruthy();

  await fireEvent.click(applyButton());
  expect(original).toHaveBeenNthCalledWith(2, originalValue);
  expect(original.mock.calls[1]?.[0]).toBe(original.mock.calls[0]?.[0]);
  expect(replacement).not.toHaveBeenCalled();
  expect(applyButton().disabled).toBe(true);

  expect(discardButton().disabled).toBe(true);
  accepted.resolve(true);
  await waitFor(() => expect(ui.queryByRole('button', { name: 'Apply changes' })).toBeNull());
  expect(ui.queryByRole('button', { name: 'Discard' })).toBeNull();
  expect(ui.queryByText(/proposal has validation warnings/i)).toBeNull();
  expect(ui.getByRole('textbox')).toBeTruthy();
});
