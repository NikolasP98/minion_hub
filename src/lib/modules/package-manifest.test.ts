import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { admitPackageInput } from './package-manifest';
import {
  PACKAGE_LIMITS,
  PackageRejection,
  ResolutionBudget,
  scanJson,
  type StructuralFlags,
} from './package-limits';
import limits from './package-fixtures/wp1-limits.json';
import { inputFor, manifestFor, recordFor } from './package-test-fixtures';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./package-fixtures/${name}.json`, import.meta.url), 'utf8'));

describe('bounded package admission', () => {
  it('refuses unknown fields, duplicate JSON properties, non-finite numbers and cyclic SDK inputs', () => {
    const input = inputFor([manifestFor('core.rbac')]);
    const m = input.catalog[0].bytes;
    input.catalog[0].bytes = m.slice(0, -1) + ',"unknown":true}';
    expect(admitPackageInput(input)).toEqual({ ok: false, code: 'invalid_manifest' });
    input.catalog[0].bytes = m.slice(0, -1) + ',"packageId":"core.rbac"}';
    expect(admitPackageInput(input)).toEqual({ ok: false, code: 'invalid_manifest' });
    input.catalog[0].bytes = m.replace('"manifestVersion":1', '"manifestVersion":1e999');
    expect(admitPackageInput(input)).toEqual({ ok: false, code: 'invalid_manifest' });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(admitPackageInput({ catalog: [], envelope: cyclic })).toEqual({
      ok: false,
      code: 'invalid_manifest',
    });
  });
  it('rejects getters without invoking them and does not normalize unsafe identities', () => {
    let invoked = false;
    const envelope = {
      get tenantId() {
        invoked = true;
        return 'org-a';
      },
    };
    expect(admitPackageInput({ catalog: [], envelope })).toEqual({
      ok: false,
      code: 'invalid_manifest',
    });
    expect(invoked).toBe(false);
    for (const id of [' Sample', 'Sample', 'sample/../host', 'sámple', 'sample ']) {
      expect(admitPackageInput(inputFor([manifestFor(id)]))).toEqual({
        ok: false,
        code: 'invalid_manifest',
      });
    }
  });
  it('refuses unsupported schemas and semantic forms instead of approximating them', () => {
    const input = inputFor([manifestFor('core.rbac')]);
    input.catalog[0].bytes = input.catalog[0].bytes.replace(
      '"manifestVersion":1',
      '"manifestVersion":2',
    );
    expect(admitPackageInput(input)).toEqual({ ok: false, code: 'unsupported_manifest' });
    for (const range of ['1.x', '1.0.0 || 2.0.0', '^1.0.0-beta', 'latest', ' 1.0.0']) {
      const m = manifestFor('core.rbac');
      m.contracts.hostAbi = range;
      expect(admitPackageInput(inputFor([m]))).toEqual({ ok: false, code: 'unsupported_manifest' });
    }
  });
  it('checks duplicate byte/artifact/provenance equality on unselected descriptors too', () => {
    const input = inputFor([manifestFor('core.rbac'), manifestFor('unselected')]);
    const duplicate = recordFor(manifestFor('unselected'));
    duplicate.provenance = 'other-publisher';
    input.catalog.push(duplicate);
    expect(admitPackageInput(input)).toEqual({ ok: false, code: 'descriptor_conflict' });
  });
  it('bounds opaque bindings and gates oversized transport before inspecting a malformed record', () => {
    const input = inputFor([manifestFor('core.rbac')]);
    input.catalog[0].provenance = 'a'.repeat(257);
    expect(admitPackageInput(input)).toMatchObject({
      code: 'limit_exceeded',
      limit: 'string_bytes',
      observed: 257,
    });
    expect(admitPackageInput({ catalog: [null], envelope: ' '.repeat(1_048_577) })).toMatchObject({
      code: 'limit_exceeded',
      limit: 'catalog_bytes',
      observed: 1_048_577,
    });
  });
  it('preserves table-order priority when several limits fail in a duplicate-heavy catalog', () => {
    const input = inputFor([manifestFor('core.rbac')]);
    input.catalog = Array.from({ length: 512 }, () => recordFor(manifestFor('core.rbac'))).concat(
      Array.from({ length: 128 }, (_, i) => recordFor(manifestFor(`p${i}`))),
    );
    const expected = {
      ok: false,
      code: 'limit_exceeded',
      phase: 'preflight',
      limit: 'package_ids',
      maximum: 128,
      observed: 129,
    };
    expect(admitPackageInput(input)).toEqual(expected);
    input.catalog.reverse();
    expect(admitPackageInput(input)).toEqual(expected);
  });
  it('counts UTF-8 bytes, raw repeated roots and implementation identities at their own bounds', () => {
    const m = manifestFor('core.rbac');
    m.localizationKey = 'é'.repeat(128);
    expect(admitPackageInput(inputFor([m])).ok).toBe(true);
    m.localizationKey += 'é';
    expect(admitPackageInput(inputFor([m]))).toMatchObject({
      code: 'limit_exceeded',
      limit: 'string_bytes',
      observed: 257,
    });
    const r = inputFor([manifestFor('core.rbac')]);
    r.envelope.roots = Array.from({ length: 17 }, () => ({ packageId: 'core.rbac', range: '*' }));
    expect(admitPackageInput(r)).toMatchObject({
      code: 'limit_exceeded',
      limit: 'roots',
      observed: 17,
    });
    const claim = { namespace: 'action', key: 'core.rbac/read', implementation: 'a'.repeat(97) };
    expect(admitPackageInput(inputFor([manifestFor('core.rbac', [], [claim])]))).toMatchObject({
      code: 'limit_exceeded',
      limit: 'identifier_bytes',
      observed: 97,
    });
  });
  it('rejects an accessor in the raw catalog array before reading its value', () => {
    let invoked = false;
    const catalog = [recordFor(manifestFor('core.rbac'))];
    Object.defineProperty(catalog, '0', {
      get() {
        invoked = true;
        return recordFor(manifestFor('core.rbac'));
      },
    });
    const input = inputFor([]);
    expect(admitPackageInput({ catalog, envelope: input.envelope })).toEqual({
      ok: false,
      code: 'invalid_manifest',
    });
    expect(invoked).toBe(false);
  });
  it('uses the reviewed frozen limits without test overrides', () => {
    expect(PACKAGE_LIMITS).toEqual(limits.limits);
  });
  for (const limit of limits.boundaryCases.filter(
    (c) => c.oneOver.expected.phase === 'preflight' && c.id !== 'json_depth',
  )) {
    it(`${limit.id}: schema-valid inclusive input passes admission`, () => {
      expect(admitPackageInput(fixture(`${limit.id}-exact`))).toMatchObject({ ok: true });
    });
    it(`${limit.id}: one over refuses the named gate`, () => {
      expect(admitPackageInput(fixture(`${limit.id}-over`))).toEqual(limit.oneOver.expected);
    });
  }
  it('bounds structural depth independently of the manifest schema', () => {
    const exactFlags = {};
    scanJson('['.repeat(16) + '0' + ']'.repeat(16), exactFlags);
    expect(exactFlags).toEqual({});
    expect(admitPackageInput(fixture('json_depth-over'))).toEqual(
      limits.boundaryCases.find((c) => c.id === 'json_depth')?.oneOver.expected,
    );
    expect(admitPackageInput(fixture('json_depth-exact'))).toEqual({
      ok: false,
      code: 'invalid_manifest',
    });
  });
  it('does not retain the one-over array element while scanning the remaining bounded input', () => {
    const flags: StructuralFlags = {};
    const decoded = scanJson('{"dependencies":[' + Array(17).fill('0').join(',') + ']}', flags);
    expect(flags.dependencies_per_descriptor).toBe(17);
    expect(
      decoded &&
        typeof decoded === 'object' &&
        'dependencies' in decoded &&
        Array.isArray(decoded.dependencies) &&
        decoded.dependencies.length,
    ).toBe(16);
  });
  for (const key of ['candidate_trials', 'resolution_steps'] as const) {
    it(`${key}: the actual counter permits exactly the cap and refuses before executing one over`, () => {
      const budget = new ResolutionBudget();
      const attempt = () => (key === 'candidate_trials' ? budget.trial() : budget.step());
      for (let i = 0; i < PACKAGE_LIMITS[key]; i++) attempt();
      expect(budget[key]).toBe(PACKAGE_LIMITS[key]);
      try {
        attempt();
        throw new Error('one-over operation was admitted');
      } catch (error) {
        expect(error).toBeInstanceOf(PackageRejection);
        if (error instanceof PackageRejection)
          expect(error.refusal).toEqual(
            limits.boundaryCases.find((c) => c.id === key)?.oneOver.expected,
          );
      }
    });
  }
  it('deduplicates exact descriptor bytes and bindings after raw admission', () => {
    const result = admitPackageInput(fixture('raw_records-exact'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.catalog).toHaveLength(1);
  });

  it('refuses excess raw records before deduplication', () => {
    expect(admitPackageInput(fixture('raw_records-over'))).toEqual({
      ok: false,
      code: 'limit_exceeded',
      phase: 'preflight',
      limit: 'raw_records',
      maximum: 512,
      observed: 513,
    });
  });
});
