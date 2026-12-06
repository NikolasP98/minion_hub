// @vitest-environment happy-dom
import { collection } from '@zag-js/tree-view';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import TreeList from './TreeList.svelte';
import StepperFixture from './_test/StepperFixture.svelte';

afterEach(cleanup);

it('names the step list and makes keyboard focus follow the selected panel', async () => {
  render(StepperFixture);
  const identity = screen.getByRole('tab', { name: 'Identity' });
  const review = screen.getByRole('tab', { name: 'Review' });
  expect(screen.getByRole('tablist', { name: 'Agent setup' })).toBeTruthy();
  expect(identity.tabIndex).toBe(0);
  expect(identity.getAttribute('aria-current')).toBe('step');
  expect(identity.parentElement?.getAttribute('aria-current')).toBeNull();
  expect(review.tabIndex).toBe(-1);
  identity.focus();
  await fireEvent.keyDown(identity, { key: 'End' });
  await waitFor(() => expect(document.activeElement).toBe(review));
  expect(review.getAttribute('aria-selected')).toBe('true');
  expect(review.getAttribute('aria-current')).toBe('step');
  expect(screen.getByRole('tabpanel', { name: 'Review' }).textContent).toBe('Review settings');
});

it('does not let the step list jump in a linear flow', async () => {
  render(StepperFixture, { props: { linear: true } });
  const identity = screen.getByRole('tab', { name: 'Identity' });
  await fireEvent.keyDown(identity, { key: 'ArrowRight' });
  await fireEvent.click(screen.getByRole('tab', { name: 'Review' }));
  expect(identity.getAttribute('aria-selected')).toBe('true');
});

it('expands and selects with keys in a named tree', async () => {
  type Node = { id: string; name: string; children?: Node[] };
  const onSelectionChange = vi.fn();
  const files = collection<Node>({
    nodeToValue: (node) => node.id,
    nodeToString: (node) => node.name,
    rootNode: {
      id: 'root',
      name: 'root',
      children: [
        { id: 'dir', name: 'Source', children: [{ id: 'config', name: 'config.json' }] },
        { id: 'readme', name: 'README.md' },
      ],
    },
  });
  const { container } = render(TreeList<Node>, {
    props: { label: 'Agent files', collection: files, onSelectionChange },
  });
  expect(screen.getByRole('tree', { name: 'Agent files' })).toBeTruthy();
  const branch = container.querySelector<HTMLElement>('[data-part="branch-control"]')!;
  branch.focus();
  await fireEvent.keyDown(branch, { key: 'ArrowRight' });
  await waitFor(() => expect(branch.dataset.state).toBe('open'));
  const config = screen.getByRole('treeitem', { name: 'config.json' });
  await fireEvent.keyDown(branch, { key: 'ArrowRight' });
  await waitFor(() => expect(document.activeElement).toBe(config));
  await fireEvent.keyDown(config, { key: 'Enter' });
  expect(onSelectionChange).toHaveBeenCalledWith(
    expect.objectContaining({ selectedValue: ['config'] }),
  );
});
