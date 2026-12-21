import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import inventory from './package-fixtures/native-inventory.json';
import ledger from './package-fixtures/input-ledger.json';
import { MODULE_MANIFEST } from './availability';
import { SLOT_DEFINITIONS } from '$lib/plugins/slots';
import { ALL_SUBRESOURCES } from '$lib/routes/route-access-registry';
import { DATASETS } from '$server/sandbox/datasets';
import { TABLE_REGISTRY } from '$lib/tables/defs';

describe('frozen host ownership inventory', () => {
  it('matches the actual module and slot registries with no duplicate canonical identities', () => {
    expect(
      inventory.records
        .filter((r) => r.namespace === 'module')
        .map((r) => r.key)
        .sort(),
    ).toEqual(Object.keys(MODULE_MANIFEST).sort());
    expect(
      inventory.records
        .filter((r) => r.namespace === 'slot')
        .map((r) => r.key)
        .sort(),
    ).toEqual([...Object.keys(SLOT_DEFINITIONS), 'crm.contact.grid'].sort());
    expect(new Set(inventory.records.map((r) => `${r.namespace}:${r.key}`)).size).toBe(
      inventory.records.length,
    );
    expect(
      inventory.records
        .filter((r) => r.namespace === 'dataset')
        .map((r) => r.key)
        .sort(),
    ).toEqual(DATASETS.map((d) => d.id).sort());
    expect(
      inventory.records
        .filter((r) => r.namespace === 'table')
        .map((r) => r.key)
        .sort(),
    ).toEqual(TABLE_REGISTRY.map((d) => d.id).sort());
    const policyKeys = new Set(
      inventory.records.filter((r) => r.namespace === 'policy').map((r) => r.key),
    );
    for (const subresource of ALL_SUBRESOURCES)
      expect(policyKeys.has(subresource.key), subresource.key).toBe(true);
    expect(
      inventory.records.find((r) => r.namespace === 'panel' && r.key === 'business.pos/offers'),
    ).toMatchObject({
      owner: 'business.pos',
      slot: 'crm.contact.grid',
      alias: 'crm.contact.grid:offers',
    });
    expect(
      inventory.records.find((r) => r.namespace === 'policy' && r.key === 'finance')?.owner,
    ).toBe('host:legacy.finance');
    expect(
      inventory.records.find((r) => r.namespace === 'module' && r.key === 'posAppointments')?.owner,
    ).toBe('business.agenda');
  });
  it('binds every extracted source and every concrete input to its frozen bytes', () => {
    for (const [path, hash] of Object.entries(inventory.sources)) {
      expect(createHash('sha256').update(readFileSync(path)).digest('hex'), path).toBe(hash);
    }
    for (const [file, hash] of Object.entries(ledger)) {
      const data = readFileSync(new URL(`./package-fixtures/${file}`, import.meta.url));
      expect(createHash('sha256').update(data).digest('hex'), file).toBe(hash);
    }
  });
});
