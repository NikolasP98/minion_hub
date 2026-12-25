import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { planPackages } from './package-plan';
import limits from './package-fixtures/wp1-limits.json';
import registryOracles from './package-fixtures/wp1-registry.json';
import { inputFor, manifestFor, recordFor, sharedInput } from './package-test-fixtures';
import type { PackageManifest } from './package-manifest';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`./package-fixtures/${name}.json`, import.meta.url), 'utf8'),
  );
}

describe('offline package planning', () => {
  for (const oracle of registryOracles.cases) {
    it(`replays the approved registry oracle: ${oracle.id}`, () => {
      const crm = manifestFor(
        'business.crm',
        [],
        [
          { namespace: 'slot', key: 'crm.contact.grid', implementation: 'slot' },
          {
            namespace: 'panel',
            key: 'business.crm/summary',
            implementation: 'summary',
            slot: 'crm.contact.grid',
          },
        ],
      );
      const pos = manifestFor(
        'business.pos',
        [],
        [
          {
            namespace: 'panel',
            key: 'business.pos/offers',
            implementation: 'crm-next-offers',
            slot: 'crm.contact.grid',
            alias: 'crm.contact.grid:offers',
          },
        ],
      );
      const input = inputFor(
        [crm, pos, manifestFor('core.rbac')],
        ['business.crm', 'business.pos', 'core.rbac'],
      );
      input.envelope.prior = {
        tenantId: 'org-a',
        revision: 7,
        generation: 7,
        roots: structuredClone(input.envelope.roots),
        packages: input.envelope.roots.map((r) => ({
          packageId: r.packageId,
          version: '1.0.0',
          optional: false,
        })),
        edges: [],
        registry: [crm, pos].flatMap((m) =>
          m.claims.map((c) => ({
            ...c,
            owner: m.packageId,
            version: '1.0.0',
            artifact: 'artifact-a',
            provenance: 'publisher-a',
            generation: 7,
          })),
        ),
      };
      input.envelope.expectedRevision = 7;
      input.envelope.expectedGeneration = 7;
      const stage = oracle.stage;
      if (stage && 'claims' in stage && stage.claims) {
        const additions = new Map<string, PackageManifest>();
        for (const c of stage.claims) {
          const m = additions.get(c.owner) ?? manifestFor(c.owner);
          m.claims.push({
            namespace: c.namespace,
            key: c.key,
            implementation: 'implementation' in c ? c.implementation : 'view',
            ...('slot' in c ? { slot: c.slot } : {}),
          });
          additions.set(c.owner, m);
        }
        for (const m of additions.values()) {
          input.catalog.push(recordFor(m));
          input.envelope.roots.push({ packageId: m.packageId, range: '*' });
        }
      }
      if (stage && 'descriptorRecords' in stage && stage.descriptorRecords) {
        for (const d of stage.descriptorRecords) {
          const r = recordFor(manifestFor(d.package));
          if (d.verifiedBytes === 'b') r.bytes += ' ';
          if ('artifact' in d) r.artifact = d.artifact;
          input.catalog.push(r);
        }
        input.envelope.roots.push({ packageId: 'sample.one', range: '*' });
      }
      if (oracle.id === 'remove-one-preserves-sibling')
        input.envelope.remove = [
          { owner: 'business.pos', contributionId: 'offers', generation: 7 },
        ];
      if (oracle.id === 'stale-disposer')
        input.envelope.remove = [
          { owner: 'business.pos', contributionId: 'offers', generation: 6 },
        ];
      const before = JSON.stringify(input);
      const result = planPackages(input);
      expect(JSON.stringify(input)).toBe(before);
      if (!oracle.expected.ok) {
        expect(result).toEqual({
          ok: false,
          code: 'code' in oracle.expected ? oracle.expected.code : '',
        });
        expect('candidate' in result).toBe(false);
      } else {
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.published).toBe(false);
        if ('stagedOccupants' in oracle.expected)
          expect(
            result.candidate.registry
              .filter((r) => r.namespace === 'panel')
              .map((r) => r.key)
              .sort(),
          ).toEqual(oracle.expected.stagedOccupants);
        if ('remainingOccupants' in oracle.expected)
          expect(
            result.candidate.registry
              .filter((r) => r.namespace === 'panel')
              .map((r) => r.key)
              .sort(),
          ).toEqual(oracle.expected.remainingOccupants);
        if ('slotOwner' in oracle.expected)
          expect(
            result.candidate.registry.find(
              (r) => r.namespace === 'slot' && r.key === 'crm.contact.grid',
            )?.owner,
          ).toBe(oracle.expected.slotOwner);
      }
      const reversed = structuredClone(input);
      reversed.catalog.reverse();
      reversed.envelope.roots.reverse();
      expect(planPackages(reversed)).toEqual(result);
    });
  }
  it('Agenda and WhatsApp share one Notifications installation with stable parent edges over twenty replays', () => {
    const input = sharedInput();
    for (let i = 0; i < 20; i++) {
      const result = planPackages(input);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.candidate.packages.map((p) => p.packageId)).toEqual([
        'business.agenda',
        'comms.whatsapp',
        'core.notifications',
        'core.rbac',
      ]);
      expect(result.candidate.edges.filter((e) => e.dependency === 'core.notifications')).toEqual([
        { owner: 'business.agenda', dependency: 'core.notifications', optional: false },
        { owner: 'comms.whatsapp', dependency: 'core.notifications', optional: false },
      ]);
      input.envelope.prior = structuredClone(result.candidate);
      input.envelope.expectedRevision = result.candidate.revision;
      input.envelope.expectedGeneration = result.candidate.generation;
    }
    input.envelope.roots = [{ packageId: 'comms.whatsapp', range: '*' }];
    const removed = planPackages(input);
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.impact.removed).toEqual(['business.agenda']);
    expect(removed.candidate.edges.filter((e) => e.dependency === 'core.notifications')).toEqual([
      { owner: 'comms.whatsapp', dependency: 'core.notifications', optional: false },
    ]);
  });
  it('retains explicit shared roots and unreferenced optional installations', () => {
    const input = sharedInput();
    input.envelope.roots.push({ packageId: 'core.notifications', range: '*' });
    const first = planPackages(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    input.envelope.prior = structuredClone(first.candidate);
    input.envelope.expectedRevision = first.candidate.revision;
    input.envelope.expectedGeneration = first.candidate.generation;
    input.envelope.roots = [{ packageId: 'core.notifications', range: '*' }];
    const result = planPackages(input);
    expect(result.ok && result.candidate.packages.map((p) => p.packageId)).toEqual([
      'core.notifications',
      'core.rbac',
    ]);
    const optional = inputFor(
      [manifestFor('core.rbac'), manifestFor('parent', ['optional']), manifestFor('optional')],
      ['parent'],
    );
    const parent = JSON.parse(optional.catalog[1].bytes) as PackageManifest;
    parent.dependencies[0].optional = true;
    optional.catalog[1] = recordFor(parent);
    const installed = planPackages(optional);
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    optional.envelope.prior = structuredClone(installed.candidate);
    optional.envelope.expectedRevision = installed.candidate.revision;
    optional.envelope.expectedGeneration = installed.candidate.generation;
    optional.envelope.roots = [];
    const retained = planPackages(optional);
    expect(retained.ok && retained.candidate.packages.map((p) => p.packageId)).toEqual([
      'core.rbac',
      'optional',
    ]);
  });
  it.each([
    ['cycle', [manifestFor('core.rbac'), manifestFor('a', ['b']), manifestFor('b', ['a'])], ['a']],
    ['missing_package', [manifestFor('core.rbac'), manifestFor('a', ['missing'])], ['a']],
  ] as const)('refuses %s without effects', (code, manifests, roots) => {
    const input = inputFor([...manifests], [...roots]);
    const before = JSON.stringify(input);
    expect(planPackages(input)).toEqual({ ok: false, code });
    expect(JSON.stringify(input)).toBe(before);
  });
  it('refuses incompatible ranges and falls back to a compatible version deterministically', () => {
    const input = sharedInput();
    const newer = manifestFor('core.notifications', ['core.rbac']);
    newer.packageVersion = '2.0.0';
    input.catalog.push(recordFor(newer));
    const agenda = JSON.parse(input.catalog[2].bytes) as PackageManifest;
    agenda.dependencies[0].range = '^1.0.0';
    input.catalog[2] = recordFor(agenda);
    const result = planPackages(input);
    expect(
      result.ok &&
        result.candidate.packages.find((p) => p.packageId === 'core.notifications')?.version,
    ).toBe('1.0.0');
    const whatsapp = JSON.parse(input.catalog[3].bytes) as PackageManifest;
    whatsapp.dependencies[0].range = '^2.0.0';
    input.catalog[3] = recordFor(whatsapp);
    expect(planPackages(input)).toEqual({ ok: false, code: 'version_conflict' });
  });
  it('prefers an existing compatible pin to a newer supported version', () => {
    const input = sharedInput();
    const first = planPackages(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    input.envelope.prior = structuredClone(first.candidate);
    input.envelope.expectedRevision = first.candidate.revision;
    input.envelope.expectedGeneration = first.candidate.generation;
    const next = manifestFor('core.notifications', ['core.rbac']);
    next.packageVersion = '2.0.0';
    input.catalog.push(recordFor(next));
    const result = planPackages(input);
    expect(
      result.ok &&
        result.candidate.packages.find((p) => p.packageId === 'core.notifications')?.version,
    ).toBe('1.0.0');
  });
  it('refuses stale revisions, foreign or incomplete snapshots, mandatory RBAC operations and absent host bindings', () => {
    const input = sharedInput();
    input.envelope.expectedRevision = 1;
    expect(planPackages(input)).toEqual({ ok: false, code: 'stale_revision' });
    input.envelope.expectedRevision = 0;
    input.envelope.expectedGeneration = 1;
    expect(planPackages(input)).toEqual({ ok: false, code: 'stale_generation' });
    input.envelope.expectedGeneration = 0;
    input.envelope.prior.tenantId = 'org-b';
    expect(planPackages(input)).toEqual({ ok: false, code: 'incomplete_snapshot' });
    input.envelope.prior.tenantId = 'org-a';
    input.envelope.disabled = ['core.rbac'];
    expect(planPackages(input)).toEqual({ ok: false, code: 'mandatory_package' });
    input.envelope.disabled = [];
    input.envelope.remove = [{ owner: 'core.rbac', contributionId: 'policy', generation: 0 }];
    expect(planPackages(input)).toEqual({ ok: false, code: 'mandatory_package' });
    input.envelope.remove = [];
    input.envelope.contracts.hostAbi = '2.0.0';
    expect(planPackages(input)).toEqual({ ok: false, code: 'unsupported_host_binding' });
  });
  it('retains a formerly required dependency when both parent roots are withdrawn', () => {
    const input = sharedInput();
    const first = planPackages(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    input.envelope.prior = structuredClone(first.candidate);
    input.envelope.expectedRevision = first.candidate.revision;
    input.envelope.expectedGeneration = first.candidate.generation;
    input.envelope.roots = [];
    const result = planPackages(input);
    expect(result.ok && result.candidate.packages.map((p) => p.packageId)).toEqual([
      'core.notifications',
      'core.rbac',
    ]);
    expect(result.ok && result.impact.removed).toEqual(['business.agenda', 'comms.whatsapp']);
  });
  it('refuses disabling a required dependency', () => {
    const input = sharedInput();
    input.envelope.disabled = ['core.notifications'];
    expect(planPackages(input)).toEqual({ ok: false, code: 'required_dependency' });
  });
  it('bounds real search and cancellation deterministically without partial output', () => {
    const input = fixture('search-exhaustion');
    const result = planPackages(input);
    expect(result).toMatchObject({
      ok: false,
      code: 'limit_exceeded',
      phase: 'resolution',
      limit: 'candidate_trials',
    });
    expect(planPackages(input)).toEqual(result);
    const controller = new AbortController();
    controller.abort();
    expect(planPackages(input, { signal: controller.signal })).toEqual({
      ok: false,
      code: 'cancelled',
    });
    expect(planPackages(fixture('steps-exhaustion'))).toEqual({
      ok: false,
      code: 'limit_exceeded',
      phase: 'resolution',
      limit: 'resolution_steps',
      maximum: 65_536,
      observed: 65_537,
    });
  });
  for (const limit of limits.boundaryCases.filter(
    (c) => !['json_depth', 'candidate_trials', 'resolution_steps'].includes(c.id),
  )) {
    it(`${limit.id}: the actual planner accepts the frozen inclusive input`, () => {
      expect(planPackages(fixture(`${limit.id}-exact`))).toMatchObject({ ok: true });
    });
    it(`${limit.id}: the actual planner refuses one over without a candidate`, () => {
      const input = fixture(`${limit.id}-over`);
      const before = JSON.stringify(input);
      expect(planPackages(input)).toEqual(limit.oneOver.expected);
      expect(JSON.stringify(input)).toBe(before);
    });
  }
  it('resolves the frozen shared diamond once per vertex without publishing or mutating input', () => {
    const input = fixture('shared-diamond');
    const before = JSON.stringify(input);
    const result = planPackages(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.published).toBe(false);
    expect(result.candidate.packages).toHaveLength(18);
    expect(result.candidate.edges).toHaveLength(32);
    expect(result.counters.expansions['core.rbac']).toBe(1);
    expect(JSON.stringify(input)).toBe(before);
    expect(Object.isFrozen(result.candidate)).toBe(true);
    expect(Object.isFrozen(result.candidate.packages[0])).toBe(true);
  });
  it('allows separate tenants to plan different compatible versions without sharing graph state', () => {
    const a = sharedInput();
    const b = sharedInput();
    b.envelope.tenantId = 'org-b';
    b.envelope.prior.tenantId = 'org-b';
    const next = manifestFor('core.notifications', ['core.rbac']);
    next.packageVersion = '2.0.0';
    b.catalog.push(recordFor(next));
    const first = planPackages(a);
    const second = planPackages(b);
    expect(
      first.ok &&
        first.candidate.packages.find((p) => p.packageId === 'core.notifications')?.version,
    ).toBe('1.0.0');
    expect(
      second.ok &&
        second.candidate.packages.find((p) => p.packageId === 'core.notifications')?.version,
    ).toBe('2.0.0');
    expect(planPackages(a)).toEqual(first);
  });
  it('preserves a host tenant UUID independently of lowercase package identifiers', () => {
    const input = sharedInput();
    input.envelope.tenantId = '123e4567-e89b-42d3-a456-426614174000';
    input.envelope.prior.tenantId = input.envelope.tenantId;
    const result = planPackages(input);
    expect(result.ok && result.candidate.tenantId).toBe(input.envelope.tenantId);
  });
  it.each([
    ['tool', 'sample/read', undefined, 'ok'],
    ['action', 'sample/read', undefined, 'ok'],
    ['panel', 'sample/view', 'unlisted.slot', 'unsupported_host_binding'],
    ['mystery', 'sample/read', undefined, 'unsupported_namespace'],
    ['gateway-rpc', 'sample/read', undefined, 'unsupported_host_binding'],
    ['route', '/crm/[shadow]', undefined, 'reserved_key'],
    ['route', '/extensions/sample/view', undefined, 'ok'],
    ['action', 'host/authentication', undefined, 'reserved_key'],
  ] as const)(
    'checks %s claim %s against native ownership and permitted slots',
    (namespace, key, slot, expected) => {
      const claims = [{ namespace, key, implementation: 'read', ...(slot ? { slot } : {}) }];
      const input = inputFor(
        [manifestFor('core.rbac'), manifestFor('sample', [], claims)],
        ['sample'],
      );
      const result = planPackages(input);
      if (expected === 'ok') expect(result.ok).toBe(true);
      else expect(result).toEqual({ ok: false, code: expected });
    },
  );
  it('does not collide the same operation spelling on explicitly different dispatch surfaces', () => {
    const m = manifestFor(
      'sample',
      [],
      [
        { namespace: 'tool', key: 'sample/read', implementation: 'tool' },
        { namespace: 'action', key: 'sample/read', implementation: 'action' },
      ],
    );
    const result = planPackages(inputFor([manifestFor('core.rbac'), m], ['sample']));
    expect(result.ok && result.candidate.registry).toHaveLength(2);
  });
});
