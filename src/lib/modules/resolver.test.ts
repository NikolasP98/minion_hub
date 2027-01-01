import { describe, expect, it } from 'vitest';
import { isModuleAvailable, resolveModuleAvailability } from './availability';
import { manifestFrom } from './sdk';

const manifest = manifestFrom([
  { id: 'finance', appPrefixes: [], toggleId: 'finance', requires: ['parent'] },
  { id: 'parent', appPrefixes: [], toggleId: 'parent' },
  {
    id: 'importer',
    appPrefixes: [],
    toggleId: 'importer',
    requires: ['finance'],
    defaultOff: true,
  },
  { id: 'orphan', appPrefixes: [], requires: ['unknown'] },
  { id: 'cycleA', appPrefixes: [], requires: ['cycleB'] },
  { id: 'cycleB', appPrefixes: [], requires: ['cycleA'] },
  { id: 'bundle', appPrefixes: [], requires: ['finance', 'parent'] },
]);

describe('declared module availability', () => {
  const available = (id: string, moduleStates: Record<string, boolean> = {}) =>
    resolveModuleAvailability(id, { kind: 'business', moduleStates }, manifest);

  it('copies an explicit default into the manifest and preserves existing defaults', () => {
    expect(manifest.importer.defaultOff).toBe(true);
    expect(Object.hasOwn(manifest.finance, 'defaultOff')).toBe(false);
    expect(available('finance')).toBe(true);
    expect(available('finance', { finance: false })).toBe(false);
  });

  it('requires explicit opt-in and every ancestor to be enabled', () => {
    expect(available('importer')).toBe(false);
    expect(available('importer', { importer: false })).toBe(false);
    expect(available('importer', { importer: true })).toBe(true);
    expect(available('importer', { importer: true, finance: false })).toBe(false);
    expect(available('importer', { importer: true, parent: false })).toBe(false);
  });

  it('rejects unknown and cyclic dependencies and permits a shared ancestor', () => {
    expect(available('unknown')).toBe(false);
    expect(available('orphan')).toBe(false);
    expect(available('cycleA')).toBe(false);
    expect(available('bundle')).toBe(true);
  });

  it('preserves unmanaged page behavior while refusing unknown declared modules', () => {
    expect(isModuleAvailable('unknown', { kind: 'business', moduleStates: {} })).toBe(true);
    expect(resolveModuleAvailability('unknown', { kind: 'business', moduleStates: {} })).toBe(
      false,
    );
  });
});
