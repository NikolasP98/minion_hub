// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import Banner from './Banner.svelte';
import CodeBlock from './CodeBlock.svelte';
import Collapsible from './Collapsible.svelte';
import Kbd from './Kbd.svelte';

const copy = createRawSnippet(() => ({ render: () => '<p>Sample content</p>' }));
afterEach(cleanup);

it('names a banner and changes the urgency without moving the content', () => {
  const banner = render(Banner, { props: { label: 'Service status', children: copy } });
  expect(screen.getByRole('status', { name: 'Service status' }).textContent).toContain(
    'Sample content',
  );
  banner.unmount();
  render(Banner, { props: { ariaLabel: 'Service error', urgent: true, children: copy } });
  expect(screen.getByRole('alert', { name: 'Service error' }).textContent).toContain(
    'Sample content',
  );
});

it('preserves native disclosure markup, initial open state and grouping', () => {
  const { container } = render(Collapsible, {
    props: { label: 'Shared question', group: 'faq', open: true, children: copy },
  });
  const details = container.querySelector('details');
  expect(details?.open).toBe(true);
  expect(details?.getAttribute('name')).toBe('faq');
  expect(details?.querySelector('summary')?.textContent).toContain('Shared question');
});

it('renders code as text inside a named region and uses native kbd text', () => {
  render(CodeBlock, { props: { label: 'Example', code: '<em>literal</em>' } });
  const region = screen.getByRole('region', { name: 'Example' });
  expect(region.querySelector('code')?.textContent).toBe('<em>literal</em>');
  expect(region.querySelector('em')).toBeNull();
  const { container } = render(Kbd, { props: { text: 'Esc' } });
  expect(container.querySelector('kbd')?.textContent?.trim()).toBe('Esc');
});
