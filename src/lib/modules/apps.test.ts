import { describe, expect, it } from 'vitest';
import { APPS, NO_APP_MODULES, appOfModule } from './apps';
import { MODULE_MANIFEST } from './availability';

describe('module app assignments', () => {
  it('assigns every manifest module to exactly one app or the no-app list', () => {
    const assigned = [...Object.values(APPS).flat(), ...NO_APP_MODULES];
    expect(assigned.sort()).toEqual(Object.keys(MODULE_MANIFEST).sort());
  });

  it('recognizes only assigned modules', () => {
    expect(appOfModule('crm')).toBe('clinic');
    expect(appOfModule('memberships')).toBe('extras');
    expect(appOfModule('workforce')).toBeNull();
    expect(appOfModule('unknown')).toBeNull();
  });
});
