// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import { groupReleasesByDay } from '$server/services/releases/release-day';
import Page from './+page.svelte';
import type { PageData } from './$types';

afterEach(cleanup);

it('renders the release anchor, its grouped notes and safe PR links', () => {
  const version = 'hub-v2026.12.29';
  const releases = groupReleasesByDay([
    {
      id: 'fixture-release',
      version: `${version}-1`,
      releasedAt: new Date('2026-12-29T00:00:00Z'),
      sections: { Nuevo: { inbox: ['Fixture release note'] } },
      prs: [
        { number: 272, title: 'Fixture', url: 'https://example.invalid/pull/272' },
        { number: 273, title: 'Unsupported destination', url: 'file:///fixture' },
      ],
    },
  ]);
  const { container, getByText, getByRole, queryByRole } = render(Page, {
    data: { releases } as PageData,
  });

  expect(
    container.querySelector(`[id="${version}"]`)?.contains(getByText('Fixture release note')),
  ).toBe(true);
  expect(getByRole('link', { name: '#272' }).getAttribute('href')).toBe(
    'https://example.invalid/pull/272',
  );
  expect(queryByRole('link', { name: '#273' })).toBeNull();
});
