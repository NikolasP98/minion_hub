// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import Work from './+page.svelte';

const fixture = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: (module: string, action: string) => fixture.permissions.includes(`${module}:${action}`),
}));
vi.mock('$app/navigation', () => ({ invalidate: vi.fn() }));
vi.mock('$lib/utils/live-polling', () => ({ startPolling: () => () => {} }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

afterEach(cleanup);

const areas = ['support', 'crm', 'sales'] as const;
const docTypes = { support: 'support_issue', crm: 'crm_contact', sales: 'sales_order' };

it.each(areas)('offers Reassign on %s rows only with edit there', (area) => {
  fixture.permissions = [...areas.map((a) => `${a}:view`), `${area}:edit`];
  render(Work, {
    data: {
      items: areas.map((module) => ({
        docType: docTypes[module],
        module,
        id: module,
        humanId: null,
        title: `Fixture ${module}`,
        status: null,
        href: `/${module}`,
        createdAt: '2026-12-01T00:00:00.000Z',
      })),
      members: [{ id: 'colleague', name: 'Colleague' }],
      rules: [],
      isAdmin: false,
      docTypes: [],
      workforceQueueAvailable: true,
    } as unknown as ComponentProps<typeof Work>['data'],
  });
  for (const module of areas) {
    const row = screen
      .getByRole('link', { name: `Fixture ${module}` })
      .closest<HTMLElement>('.row')!;
    expect(within(row).queryAllByLabelText(m.common_assignee()).length > 0).toBe(module === area);
  }
});
