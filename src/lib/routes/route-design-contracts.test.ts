import { describe, expect, it, vi } from 'vitest';
import {
  prepareCapturePlanEntry,
  resolveCaptureMatrix,
  resetCapturePlanEntry,
} from './capture-route-resolver';
import { CAPTURE_FIXTURE_IDS, CUSTOM_PAGE_CAPTURE_ID } from './capture-fixtures';
import { COMPONENT_DESIGN_REGISTRY } from './component-design-registry';
import { PUBLIC_ROUTE_PATTERNS } from './route-access-policies';
import {
  REDIRECT_DESIGN_MANIFEST,
  ROUTE_DESIGN_MANIFEST,
  SCREEN_DESIGN_MANIFEST,
} from './route-design-manifest';
import {
  ROUTE_CONTRACT_EXPECTATIONS,
  validateComponentDesignRegistry,
  validateFilesystemRouteCoverage,
  validateNavReferences,
  validateRedirectSourceContracts,
  validateRouteDesignManifest,
} from './route-design-validation';
import {
  buildComponentContractSnapshot,
  discoverNavReferences,
  discoverPageEndpoints,
  discoverRedirectSources,
} from '$server/ui-audit/route-contract-filesystem';

const projectRoot = process.cwd();
// The disposable Loans screens belong in the filesystem inventory but are not
// registered Hub screens or production capture targets.
const qaOnlyPatterns = new Set(['/home/loans-qa', '/home/loans-qa/[id]']);

describe('route design contracts', () => {
  it('retains the existing Appearance settings surface without adding another page', () => {
    expect(
      ROUTE_DESIGN_MANIFEST.filter((route) => route.pattern === '/settings/appearance'),
    ).toHaveLength(1);
    expect(
      SCREEN_DESIGN_MANIFEST.find((route) => route.pattern === '/settings/appearance')?.archetype,
    ).toBe('form-settings');
    expect(
      discoverPageEndpoints(projectRoot).filter(
        (route) => route.pattern === '/settings/appearance',
      ),
    ).toHaveLength(1);
  });
  it('covers the complete filesystem inventory with valid metadata', () => {
    const patterns = discoverPageEndpoints(projectRoot).map((endpoint) => endpoint.pattern);
    expect(new Set(patterns.filter((pattern) => qaOnlyPatterns.has(pattern)))).toEqual(
      qaOnlyPatterns,
    );
    const endpoints = patterns.filter((pattern) => !qaOnlyPatterns.has(pattern));
    expect(endpoints).toHaveLength(ROUTE_CONTRACT_EXPECTATIONS.endpoints);
    expect(ROUTE_DESIGN_MANIFEST).toHaveLength(ROUTE_CONTRACT_EXPECTATIONS.endpoints);
    expect(SCREEN_DESIGN_MANIFEST).toHaveLength(ROUTE_CONTRACT_EXPECTATIONS.screens);
    expect(REDIRECT_DESIGN_MANIFEST).toHaveLength(ROUTE_CONTRACT_EXPECTATIONS.redirects);
    expect(CAPTURE_FIXTURE_IDS).toHaveLength(ROUTE_CONTRACT_EXPECTATIONS.fixtures);
    expect(validateRouteDesignManifest()).toEqual([]);
    expect(validateFilesystemRouteCoverage(endpoints)).toEqual([]);
  });

  it('detects filesystem routes that are not registered', () => {
    const patterns = discoverPageEndpoints(projectRoot)
      .map((endpoint) => endpoint.pattern)
      .filter((pattern) => !qaOnlyPatterns.has(pattern));
    const issues = validateFilesystemRouteCoverage([...patterns, '/audit/unregistered']);
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'filesystem.unregistered', subject: '/audit/unregistered' }),
    );
  });

  it('includes both custom-page screens with a resolved disposable detail fixture', async () => {
    const patterns = ['/home/pages', '/home/pages/[id]'];
    const screens = SCREEN_DESIGN_MANIFEST.filter((route) => patterns.includes(route.pattern));
    expect(screens.map((route) => route.pattern)).toEqual(patterns);
    for (const screen of screens) {
      expect(screen.accessPolicyId).toBe('org-capability:settings:manage');
    }
    const matrix = await resolveCaptureMatrix(screens, { namespace: 'custom-pages' });
    expect(matrix).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pattern: '/home/pages', url: '/home/pages' }),
        expect.objectContaining({
          pattern: '/home/pages/[id]',
          url: '/home/pages/' + CUSTOM_PAGE_CAPTURE_ID,
          fixtureId: 'custom-page-detail',
          state: 'default',
        }),
      ]),
    );
  });

  it('assigns every endpoint to one complete Phase 5 migration wave', () => {
    const counts = ROUTE_DESIGN_MANIFEST.reduce<Record<string, number>>((output, route) => {
      output[route.migrationWave] = (output[route.migrationWave] ?? 0) + 1;
      return output;
    }, {});
    // B lost one when /pos/refills was removed — stock operations live only in
    // the stock module now. /socials/ad-performance merged into /socials/campaigns
    // (conversations columns) and its route removed. /pos/settings
    // (payment-methods config) added one more. /finances/purchases
    // (purchases-rce module spec) added one more. /crm/graph, /finances/products,
    // /stock/consumption and /stock/consume (all wave B) retired
    // (hub-stock-crm-ux-consolidation spec) — B lost four more. The dedicated
    // POS catalog create and edit pages add two Wave-B form surfaces.
    // /scheduling/bookings/[id]/edit (erp-core-modules-attachments spec S5)
    // added one more Wave-B form surface. /pos/accounts (client credit,
    // packages and instalment plans) and /pos/appointments/new (the
    // new-appointment modal became a page) add two more Wave-B surfaces.
    // /settings/tables (table registry: ID prefixes + field overrides) adds
    // one Wave-A organization settings surface.
    // /pos/tickets/[id] (the POS ticket record page) adds one more Wave-B
    // record-detail surface.
    // /finances/purchases/[id] (receipt ↔ purchase link, spec 2026-09-28
    // table-open-modes Bundle D) adds one more Wave-B record-detail surface.
    // /pos/history (unified sell-page activity popover's "view all" target,
    // hub-pos-sell-history-unified spec) adds one more Wave-B collection surface.
    // /notifications/daily (inbox scope-tiers spec S1) adds one more Wave-A
    // platform-reliability surface.
    // /changelog (inbox scope-tiers spec S3) adds one more Wave-A
    // platform-reliability surface.
    // /sandbox (spec 010-hub-sandbox-pages) adds one more Wave-A
    // platform-reliability surface.
    // /crm/doors + /crm/doors/[id] (spec 041 S0) add two Wave-B surfaces and
    // the public /d/[slug] adds one Wave-E public surface.
    // /orgs/plans (spec 043 S1) adds one more Wave-A organization surface.
    // /settings/developers (spec 121 S1) adds one more Wave-A organization surface.
    // /pos/funnel (spec 132) adds one more Wave-B collection surface.
    // /oauth/authorize (spec 143) adds one more Wave-E public-auth surface.
    // /settings/record-locks (spec 140 S2) adds one more Wave-A organization surface.
    // /channels/whatsapp (spec 168 S1) adds one Wave-B business surface; its diagnostics one Wave-A.
    // Spec 164 adds the Custom pages collection and detail in Wave A.
    // /finances/result (spec 214) adds one more Wave-B business surface.
    expect(counts).toEqual({ A: 43, B: 80, C: 17, D: 23, E: 11 });
    expect(
      ROUTE_DESIGN_MANIFEST.find((route) => route.pattern === '/memberships')?.migrationWave,
    ).toBe('B');
    expect(
      ROUTE_DESIGN_MANIFEST.find((route) => route.pattern === '/workshop/[...path]')?.migrationWave,
    ).toBe('D');
    expect(
      ROUTE_DESIGN_MANIFEST.find((route) => route.pattern === '/plugins/[id]')?.migrationWave,
    ).toBe('D');
  });

  it('keeps redirect status, target and preservation behavior aligned with source', () => {
    const sources = discoverRedirectSources(projectRoot, REDIRECT_DESIGN_MANIFEST);
    expect(sources).toHaveLength(ROUTE_CONTRACT_EXPECTATIONS.redirects);
    expect(validateRedirectSourceContracts(sources)).toEqual([]);
  });

  it('keeps public routes on applicable state sets instead of a universal superset', () => {
    const expected: Readonly<Record<string, readonly string[]>> = {
      '/auth/reset': [
        'default',
        'validation-error',
        'submitting',
        'success',
        'expired',
        'recoverable-error',
      ],
      '/book/[slug]': [
        'default',
        'loading',
        'empty',
        'submitting',
        'success',
        'not-found',
        'recoverable-error',
      ],
      '/d/[slug]': ['default', 'not-found'],
      '/invite/accept': ['default'],
      '/join': ['default', 'validation-error', 'submitting', 'recoverable-error'],
      '/join/sent': ['complete'],
      '/link/[code]': ['default', 'submitting', 'success', 'expired', 'recoverable-error'],
      '/login': ['default', 'validation-error', 'submitting', 'recoverable-error'],
      '/login/forgot': ['default', 'validation-error', 'submitting', 'success'],
      '/oauth/authorize': ['default', 'validation-error', 'submitting', 'recoverable-error'],
      '/onboarding': ['default', 'validation-error', 'submitting', 'recoverable-error'],
    };
    for (const [pattern, states] of Object.entries(expected)) {
      const route = SCREEN_DESIGN_MANIFEST.find((candidate) => candidate.pattern === pattern);
      expect(route?.capture.states, pattern).toEqual(states);
    }
  });

  it('distinguishes unprotected pages from authenticated auth/onboarding screens', () => {
    expect([...PUBLIC_ROUTE_PATTERNS].sort()).toEqual([
      '/auth/reset',
      '/book/[slug]',
      '/d/[slug]',
      '/invite/accept',
      '/login',
      '/login/forgot',
    ]);
    for (const pattern of ['/join', '/join/sent', '/link/[code]', '/onboarding']) {
      const route = SCREEN_DESIGN_MANIFEST.find((candidate) => candidate.pattern === pattern);
      expect(route?.accessPolicyId, pattern).not.toBe('public');
    }
  });

  it('limits owner-filtered and destructive states to routes that can render them', () => {
    const ownerFiltered = SCREEN_DESIGN_MANIFEST.filter((route) =>
      route.capture.states.includes('owner-filtered'),
    ).map((route) => route.pattern);
    expect(ownerFiltered.sort()).toEqual(['/crm/[contactId]', '/sales/[id]', '/support/[id]']);

    const destructive = SCREEN_DESIGN_MANIFEST.filter((route) =>
      route.capture.states.includes('destructive-confirm'),
    ).map((route) => route.pattern);
    expect(destructive.sort()).toEqual(['/brains/[id]', '/crm/[contactId]', '/stock/entries/[id]']);
  });

  it('builds a capture plan without pretending state fixtures have been prepared', async () => {
    const route = SCREEN_DESIGN_MANIFEST.find((candidate) => candidate.pattern === '/tools/[id]');
    expect(route).toBeDefined();
    if (!route) return;
    const provisionFixture = vi.fn();
    const plan = await resolveCaptureMatrix([route], {
      namespace: 'route-contract-test',
      provisionFixture,
    });
    expect(provisionFixture).not.toHaveBeenCalled();
    expect(new Set(plan.map((entry) => entry.scenarioKey)).size).toBe(plan.length);

    const prepareState = vi.fn();
    const url = await prepareCapturePlanEntry(route, plan[0], {
      namespace: 'route-contract-test',
      provisionFixture,
      prepareState,
    });
    expect(url).toContain('/tools/audit-gateway-tool');
    expect(provisionFixture).toHaveBeenCalledOnce();
    expect(prepareState).toHaveBeenCalledWith(expect.objectContaining({ url }));
  });

  it('runs fixture reset hooks after a capture entry', async () => {
    const route = SCREEN_DESIGN_MANIFEST.find((candidate) => candidate.pattern === '/tools/[id]');
    expect(route).toBeDefined();
    if (!route) return;
    const plan = await resolveCaptureMatrix([route], { namespace: 'route-contract-test' });
    const resetFixture = vi.fn();
    const resetState = vi.fn();
    await resetCapturePlanEntry(
      route,
      { namespace: 'route-contract-test', resetFixture, resetState },
      plan[0],
    );
    expect(resetState).toHaveBeenCalledWith(plan[0]);
    expect(resetFixture).toHaveBeenCalledOnce();
  });

  it('resolves static and templated navigation hrefs through the route contract', () => {
    const references = discoverNavReferences(projectRoot);
    expect(references.length).toBeGreaterThan(30);
    expect(references).toContainEqual(expect.objectContaining({ href: '/plugins/[dynamic]' }));
    expect(validateNavReferences(references)).toEqual([]);
  });
});

describe('component design contracts', () => {
  it('resolves every component and matches declared variant unions', () => {
    const snapshot = buildComponentContractSnapshot(projectRoot, COMPONENT_DESIGN_REGISTRY);
    expect(validateComponentDesignRegistry(snapshot)).toEqual([]);
  });

  it('detects source/metadata variant drift', () => {
    const snapshot = buildComponentContractSnapshot(projectRoot, COMPONENT_DESIGN_REGISTRY);
    const drifted = COMPONENT_DESIGN_REGISTRY.map((entry) =>
      entry.codeId === 'primitive.button'
        ? { ...entry, variants: { ...entry.variants, variant: ['primary'] } }
        : entry,
    );
    expect(validateComponentDesignRegistry(snapshot, drifted)).toContainEqual(
      expect.objectContaining({ code: 'component.contract-drift', subject: 'primitive.button' }),
    );
  });
});
