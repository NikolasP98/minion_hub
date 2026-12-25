import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import limits from './package-fixtures/wp1-limits.json';
import { planPackages } from './package-plan';
import { admitPackageInput } from './package-manifest';
import { PACKAGE_LIMITS } from './package-limits';
import { inputFor, manifestFor, recordFor } from './package-test-fixtures';

describe('WP1 independent review regressions', () => {
  it.each(['slot', 'module', 'action'])(
    'S1 refuses an incomplete prior %s instead of repairing it',
    (namespace) => {
      const input = inputFor(
        [
          manifestFor('core.rbac'),
          manifestFor(
            'business.crm',
            [],
            [{ namespace, key: 'business.crm/test', implementation: 'test' }],
          ),
        ],
        ['business.crm'],
      );
      const first = planPackages(input);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      input.envelope.prior = structuredClone(first.candidate);
      input.envelope.expectedRevision = first.candidate.revision;
      input.envelope.expectedGeneration = first.candidate.generation;
      input.envelope.prior.registry = [];
      const before = JSON.stringify(input);
      expect(planPackages(input)).toEqual({ ok: false, code: 'incomplete_snapshot' });
      expect(JSON.stringify(input)).toBe(before);
    },
  );

  it('F1 atomically refuses a stale disposer against an upgraded replacement; same-generation removal preserves its sibling', () => {
    const original = manifestFor(
      'business.pos',
      [],
      [
        {
          namespace: 'panel',
          key: 'business.pos/offers',
          implementation: 'first',
          slot: 'crm.contact.grid',
        },
      ],
    );
    const sibling = manifestFor(
      'business.crm',
      [],
      [
        {
          namespace: 'panel',
          key: 'business.crm/summary',
          implementation: 'summary',
          slot: 'crm.contact.grid',
        },
      ],
    );
    const input = inputFor(
      [manifestFor('core.rbac'), original, sibling],
      ['business.pos', 'business.crm'],
    );
    const first = planPackages(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    input.envelope.prior = structuredClone(first.candidate);
    input.envelope.expectedRevision = first.candidate.revision;
    input.envelope.expectedGeneration = first.candidate.generation;
    input.envelope.remove = [{ owner: 'business.pos', contributionId: 'offers', generation: 1 }];
    const removed = planPackages(input);
    expect(removed.ok && removed.candidate.registry.map((r) => r.key)).toEqual([
      'business.crm/summary',
    ]);
    const replacement = structuredClone(original);
    replacement.packageVersion = '2.0.0';
    replacement.claims[0].implementation = 'second';
    input.catalog.push(recordFor(replacement));
    input.envelope.roots.find((r) => r.packageId === 'business.pos')!.range = '2.0.0';
    const before = JSON.stringify(input);
    expect(planPackages(input)).toEqual({ ok: false, code: 'stale_generation' });
    expect(JSON.stringify(input)).toBe(before);
    const control = structuredClone(input);
    control.envelope.remove = [];
    const upgraded = planPackages(control);
    expect(
      upgraded.ok && upgraded.candidate.registry.find((r) => r.owner === 'business.pos'),
    ).toMatchObject({
      version: '2.0.0',
      implementation: 'second',
      generation: 2,
    });
  });

  it('F2 recognizes a generated native form-tool reservation before new-key formatting', () => {
    const input = inputFor([
      manifestFor(
        'core.rbac',
        [],
        [
          {
            namespace: 'tool',
            key: 'fill_stock_item',
            implementation: 'takeover',
          },
        ],
      ),
    ]);
    expect(planPackages(input)).toEqual({ ok: false, code: 'reserved_key' });
  });

  it('F3 gates combined depth/byte failures equally for SDK and raw envelopes in either field order', () => {
    let nested: unknown = 0;
    for (let i = 0; i < 21; i++) nested = { child: nested };
    const huge = 'a'.repeat(PACKAGE_LIMITS.catalog_bytes + 1);
    for (const envelope of [
      { nested, huge },
      { huge, nested },
    ]) {
      for (const representation of [envelope, JSON.stringify(envelope)]) {
        expect(admitPackageInput({ catalog: [], envelope: representation })).toEqual({
          ok: false,
          code: 'limit_exceeded',
          phase: 'preflight',
          limit: 'catalog_bytes',
          maximum: 1048576,
          observed: 1048577,
        });
      }
    }
  });

  it('F3 measures JSON escape bytes identically before raw/SDK string admission', () => {
    const envelope = { payload: '\n'.repeat(400_000) };
    for (const representation of [envelope, JSON.stringify(envelope)])
      expect(admitPackageInput({ catalog: [], envelope: representation })).toMatchObject({
        code: 'limit_exceeded',
        limit: 'string_bytes',
        observed: 257,
      });
  });

  for (const boundary of limits.boundaryCases.filter(
    (c) => c.oneOver.expected.phase === 'preflight',
  )) {
    it(`F3 preserves ${boundary.id} priority with a malformed record in either catalog order`, () => {
      for (const reverse of [false, true]) {
        const input = JSON.parse(
          readFileSync(
            new URL(`./package-fixtures/${boundary.id}-over.json`, import.meta.url),
            'utf8',
          ),
        ) as {
          catalog: unknown[];
          envelope: unknown;
        };
        input.catalog.push(null);
        if (reverse) input.catalog.reverse();
        const representations =
          typeof input.envelope === 'string'
            ? [input.envelope]
            : [input.envelope, JSON.stringify(input.envelope)];
        for (const envelope of representations) {
          const request = { catalog: input.catalog, envelope };
          const before = JSON.stringify(request);
          expect(planPackages(request)).toEqual(boundary.oneOver.expected);
          expect(JSON.stringify(request)).toBe(before);
        }
      }
    });
  }

  it('F3 gates malformed-record permutations after transport and structural budgets', () => {
    const valid = inputFor([manifestFor('core.rbac')]);
    for (const size of [PACKAGE_LIMITS.catalog_bytes + 1, PACKAGE_LIMITS.descriptor_bytes + 1]) {
      const oversized = { ...valid.catalog[0], bytes: ' '.repeat(size) };
      for (const catalog of [
        [null, oversized],
        [oversized, null],
      ]) {
        expect(admitPackageInput({ catalog, envelope: valid.envelope })).toMatchObject({
          code: 'limit_exceeded',
          limit: size > PACKAGE_LIMITS.catalog_bytes ? 'catalog_bytes' : 'descriptor_bytes',
        });
      }
    }
    const malformed = { ...valid.catalog[0], bytes: '{' };
    const longIdentity = recordFor(manifestFor('a'.repeat(97)));
    for (const catalog of [
      [malformed, longIdentity],
      [longIdentity, malformed],
    ]) {
      expect(admitPackageInput({ catalog, envelope: valid.envelope })).toMatchObject({
        code: 'limit_exceeded',
        limit: 'identifier_bytes',
        observed: 97,
      });
    }
  });

  it('F3 charges each own unknown-field value once when structural rereads exceed retained records', () => {
    for (const extra of [
      { unknown: 'a'.repeat(600_000) },
      { unknown: 'a'.repeat(300_000), other: 'a'.repeat(300_000) },
    ]) {
      for (const reverse of [false, true]) {
        const input = inputFor([manifestFor('core.rbac')]);
        input.catalog = Array.from({ length: 513 }, () => ({ ...input.catalog[0] }));
        input.catalog.push({ ...input.catalog[0], ...extra });
        if (reverse) input.catalog.reverse();
        for (const envelope of [input.envelope, JSON.stringify(input.envelope)]) {
          const request = { catalog: input.catalog, envelope };
          const before = JSON.stringify(request);
          expect(Buffer.byteLength(before)).toBeLessThan(PACKAGE_LIMITS.catalog_bytes);
          expect(planPackages(request)).toEqual({
            ok: false,
            code: 'limit_exceeded',
            phase: 'preflight',
            limit: 'raw_records',
            maximum: 512,
            observed: 513,
          });
          expect(JSON.stringify(request)).toBe(before);
        }
      }
    }
  });

  it('F3 counts separate own unknown-field values even when they contain the same string', () => {
    const value = 'a'.repeat(600_000);
    const input = inputFor([manifestFor('core.rbac')]);
    const extra = { ...input.catalog[0], unknown: value, other: value };
    for (const catalog of [
      [extra, ...input.catalog],
      [...input.catalog, extra],
    ]) {
      for (const envelope of [input.envelope, JSON.stringify(input.envelope)]) {
        expect(planPackages({ catalog, envelope })).toEqual({
          ok: false,
          code: 'limit_exceeded',
          phase: 'preflight',
          limit: 'catalog_bytes',
          maximum: 1048576,
          observed: 1048577,
        });
      }
    }
  });

  it('F3 bounds scalar package identities in disabled arrays for SDK and raw envelopes', () => {
    const input = inputFor([manifestFor('core.rbac')]);
    input.envelope.disabled = ['a'.repeat(97)];
    for (const envelope of [input.envelope, JSON.stringify(input.envelope)])
      expect(admitPackageInput({ catalog: input.catalog, envelope })).toMatchObject({
        code: 'limit_exceeded',
        limit: 'identifier_bytes',
        observed: 97,
      });
  });

  it.each([0, 1, 2])(
    'F4 admits the inclusive safe-integer endpoint in component %i of an exact release',
    (component) => {
      const parts = ['0', '0', '0'];
      parts[component] = String(Number.MAX_SAFE_INTEGER);
      const m = manifestFor('core.rbac');
      m.packageVersion = parts.join('.');
      const input = inputFor([m]);
      input.envelope.roots[0].range = m.packageVersion;
      expect(planPackages(input).ok).toBe(true);
      parts[component] = '9007199254740992';
      m.packageVersion = parts.join('.');
      expect(planPackages(inputFor([m]))).toEqual({ ok: false, code: 'unsupported_manifest' });
    },
  );

  it('F4 checks shorthand overflow separately from inclusive exact components', () => {
    const m = manifestFor('core.rbac');
    m.packageVersion = '9007199254740991.0.0';
    const input = inputFor([m]);
    input.envelope.roots[0].range = '~9007199254740991.0.0';
    expect(planPackages(input).ok).toBe(true);
    for (const range of [
      '^9007199254740991.0.0',
      '~0.9007199254740991.0',
      '^0.0.9007199254740991',
    ]) {
      input.envelope.roots[0].range = range;
      expect(planPackages(input)).toEqual({ ok: false, code: 'unsupported_manifest' });
    }
  });
});
