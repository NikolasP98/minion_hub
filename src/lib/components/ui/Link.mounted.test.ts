// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import Link from './Link.svelte';

afterEach(cleanup);

it('renders native navigation and protects new tabs by default', () => {
  render(Link, { props: { text: 'Terms', href: 'https://example.test/terms', target: '_blank' } });
  const link = screen.getByRole('link', { name: 'Terms' });
  expect(link.tagName).toBe('A');
  expect(link.getAttribute('href')).toBe('https://example.test/terms');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  expect(link.classList.contains('inline-link')).toBe(true);
});

it('preserves the accessible name, classes, and activation handler of a bare record link', async () => {
  const onclick = vi.fn((event: MouseEvent) => event.preventDefault());
  const icon = createRawSnippet(() => ({ render: () => '<span aria-hidden="true">↗</span>' }));
  render(Link, {
    props: {
      children: icon,
      'aria-label': 'Open record',
      href: '/crm/record',
      presentation: 'bare',
      class: 'open-record',
      onclick,
    },
  });
  const link = screen.getByRole('link', { name: 'Open record' });
  expect(link.getAttribute('href')).toBe('/crm/record');
  expect(link.classList.contains('open-record')).toBe(true);
  expect(link.classList.contains('inline-link')).toBe(false);
  await fireEvent.click(link);
  expect(onclick).toHaveBeenCalledOnce();
});
