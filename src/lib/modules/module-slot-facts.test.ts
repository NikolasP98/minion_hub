import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/paraglide/messages', () => {
  throw new Error('Server availability must not load the localized UI');
});
vi.mock('$lib/components/crm/CrmNextOffers.svelte', () => {
  throw new Error('Server availability must not load slot renderers');
});

describe('CRM/POS slot facts', () => {
  it('declares the host slot and its POS contribution without changing availability', async () => {
    const { crmFacts } = await import('./crm/facts');
    const { posFacts } = await import('./pos/facts');
    const { MODULE_MANIFEST, resolveModuleForPath } = await import('./availability');

    expect(crmFacts.slots).toEqual(['crm.contact.grid']);
    expect(posFacts.contributions).toEqual([{ slot: 'crm.contact.grid', id: 'offers' }]);
    expect(MODULE_MANIFEST.crm).toStrictEqual({
      appPrefixes: ['/crm', '/clinic'],
      toggleId: 'crm',
    });
    expect(MODULE_MANIFEST.pos).toStrictEqual({
      appPrefixes: ['/pos'],
      toggleId: 'pos',
      kinds: ['business'],
    });
    expect(resolveModuleForPath('/crm/contact')).toMatchObject({ moduleId: 'crm' });
    expect(resolveModuleForPath('/pos/catalog')).toMatchObject({ moduleId: 'pos' });
    expect(resolveModuleForPath('/pos/appointments')).toMatchObject({
      moduleId: 'posAppointments',
      entry: { requires: ['pos', 'scheduling'] },
    });
  });

  it('projects only availability keys even when module facts acquire more metadata', async () => {
    const { manifestFrom } = await import('./sdk');
    const facts = { id: 'pilot', appPrefixes: ['/pilot'], label: 'not availability' } as const;
    expect(manifestFrom([facts])).toStrictEqual({ pilot: { appPrefixes: ['/pilot'] } });
  });
});
