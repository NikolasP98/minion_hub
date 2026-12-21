// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { SYSTEM_AUTOMATIONS } from '$lib/automations/system-automations';
import Page from './+page.svelte';

vi.mock('$lib/components/artifacts/ArtifactCreateModal.svelte', () => ({ default: () => {} }));
vi.mock('$lib/state/gateway/gateway-data.svelte', () => ({ visibleAgents: { value: [] } }));
vi.mock('$lib/state/gateway/connection.svelte', () => ({ conn: { connected: false } }));
vi.mock('$lib/state/config/config.svelte', () => ({
  configState: { loaded: true, loading: false },
  loadConfig: vi.fn(),
  getField: () => [],
}));

afterEach(cleanup);

it('renders every catalog resource with its title and scheduled cadence', () => {
  const data = {
    systemAgents: [
      {
        id: 'scheduling.reminders',
        source: 'system',
        name: m.sysagent_reminders_name(),
        role: m.sysagent_reminders_role(),
        description: m.sysagent_reminders_desc(),
        avatarUrl: '/synthetic/reminders.svg',
        trigger: m.sysagent_reminders_trigger(),
        managePath: '/scheduling/reminders',
        status: { enabled: true, state: 'attention', detail: m.sysagent_status_no_account() },
      },
    ],
    workforceAgents: [],
    isAdmin: true,
    artifactsByAgent: {},
  } as unknown as ComponentProps<typeof Page>['data'];
  const view = render(Page, { data });
  expect(view.getByRole('heading', { name: m.autonomous_page_title() })).toBeTruthy();
  expect(view.container.querySelectorAll('article.auto-card')).toHaveLength(
    SYSTEM_AUTOMATIONS.length,
  );
  for (const entry of SYSTEM_AUTOMATIONS)
    expect(view.getByText(entry.path, { exact: true })).toBeTruthy();
  expect(view.getByText(m.automation_brain_vector_health_title())).toBeTruthy();
  expect(view.getByText(m.automation_marketplace_sync_title())).toBeTruthy();
  expect(view.getByText(m.automation_cadence_five_minutes())).toBeTruthy();
  expect(view.getByText(m.automation_cadence_weekly())).toBeTruthy();
  // The built-in Reminders card also represents Telegram/email configurations.
  // Its descriptive and missing-sender copy must not assume a specific channel.
  expect(view.queryAllByText(/\bWhatsApp\b/)).toHaveLength(0);
});
