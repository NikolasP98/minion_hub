import { afterEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  HUB_APPOINTMENT_JOURNEY_ORG_IDS: undefined as string | undefined,
}));
vi.mock('$env/dynamic/private', () => ({ env }));
const { appointmentJourneyEnabled } = await import('./appointment-journey-config');

afterEach(() => (env.HUB_APPOINTMENT_JOURNEY_ORG_IDS = undefined));

describe('who sees the appointment test page', () => {
  it('nobody unless an organization is named', () => {
    expect(appointmentJourneyEnabled('org-a')).toBe(false);
    env.HUB_APPOINTMENT_JOURNEY_ORG_IDS = '*';
    expect(appointmentJourneyEnabled('org-a')).toBe(false);
    expect(appointmentJourneyEnabled('*')).toBe(false);
  });
  it('only the named organizations', () => {
    env.HUB_APPOINTMENT_JOURNEY_ORG_IDS = 'org-a, org-b';
    expect(['org-a', 'org-b', 'org-c', null].map(appointmentJourneyEnabled)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
