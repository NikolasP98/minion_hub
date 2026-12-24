import assert from 'node:assert/strict';
import { expect, type BrowserContext, type Page, type Request } from '@playwright/test';
import { canonicalPath } from '../../src/lib/canonical-path';
import type { NavConfig } from '../../src/lib/nav/custom-sections';
import { isAppRouteBlocked, type RouteGuardContext } from '../../src/lib/modules/route-guard';
import { decideRouteAccess } from '../../src/lib/routes/route-access-policies';
import { ROUTE_DESIGN_MANIFEST } from '../../src/lib/routes/route-design-manifest';
import { legacyServerIdFor } from './gateway-bootstrap';
import { scanWhatsAppOff } from './plugin-off-visible-labels';
import { decodePageBranches, validatePageCells } from './plugin-off-proof';
import { matrixUuid, personaEmail } from './seed/ids';
import { PLUGIN_PROOF_PERSONAS, pluginProofId } from './seed/plugin-off-ids';

type Persona = {
  state: 'on' | 'off';
  role: 'admin' | 'member' | 'staff';
  context: BrowserContext;
  orgId: string;
  profileId: string;
  platformContext?: BrowserContext;
};
type Options = {
  base: string;
  personas: Persona[];
  scan: (page: Page) => Promise<void>;
  screenshot: (page: Page, name: string) => Promise<void>;
  report: (check: string, detail?: unknown) => void;
  diagnostics?: boolean;
};

type SpecialPage = {
  label: string;
  path: string;
  prepare: (page: Page, persona: Persona) => Promise<void>;
  platform?: boolean;
  verify?: (page: Page, persona: Persona) => Promise<void>;
  preflight?: (base: string, persona: Persona) => Promise<void>;
  roles?: readonly Persona['role'][];
  status?: (persona: Persona) => number;
};
type Cell = {
  label: string;
  path: string;
  destinations?: readonly string[];
  landings?: readonly string[];
  status: number;
  clientRedirect?: string;
  prepare?: SpecialPage['prepare'];
  platform?: boolean;
  verify?: SpecialPage['verify'];
  preflight?: SpecialPage['preflight'];
};

type CellResult = {
  persona: string;
  label: string;
  path: string;
  landed?: string;
  status?: number;
  connectedCompanyId?: string;
  issue?: string;
  phase?:
    | 'preflight'
    | 'navigation'
    | 'redirect'
    | 'response'
    | 'readiness'
    | 'control'
    | 'scan'
    | 'screenshot';
  detail?: string;
  firstAttempt?: Pick<CellResult, 'issue' | 'phase' | 'detail'>;
};

async function ready(page: Page) {
  await expect(page.locator('#main-content')).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('[aria-busy="true"]').first()).toHaveCount(0, { timeout: 25_000 });
}
const visible = (page: Page, label: string | RegExp) =>
  expect(page.getByText(label).first()).toBeVisible({ timeout: 25_000 });
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).first();
const id = (state: Persona['state'], fixture: string) => matrixUuid(pluginProofId(state, fixture));
const identityFixtureEmail = ({ state }: Persona) =>
  personaEmail(state === 'on' ? PLUGIN_PROOF_PERSONAS.aMember : PLUGIN_PROOF_PERSONAS.bMember);

function specialPages({ state, orgId }: Persona): SpecialPage[] {
  const serverId = encodeURIComponent(legacyServerIdFor(orgId, state === 'on'));
  return [
    {
      label: 'comms-channels',
      path: '/settings?s=comms',
      prepare: async (page) => {
        const panel = page.locator('[role="tabpanel"]:visible');
        const group = panel.locator('button[aria-controls="config-group-panel-channels"]');
        await expect(
          group,
          'Messaging Channels after connecting to the fixture gateway',
        ).toBeVisible({ timeout: 25000 });
        if ((await group.getAttribute('aria-expanded')) !== 'true') await group.press('Enter');
        await expect(group).toHaveAttribute('aria-expanded', 'true', { timeout: 25_000 });
        await expect(panel.getByRole('button', { name: /^Import\b/ }).first()).toBeVisible({
          timeout: 25_000,
        });
        await expect(panel.getByText('Loading channels...', { exact: true })).toHaveCount(0);
      },
    },
    {
      label: 'agents-bindings',
      path: '/settings?s=agents',
      prepare: async (page) => {
        await visible(page, 'QA-TG-BINDING');
      },
      verify: async (page, persona) => {
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-BINDING');
      },
    },
    {
      label: 'security-secrets',
      path: '/settings?s=security',
      prepare: async (page) => {
        await visible(page, 'QA-TG-SECRET');
      },
      verify: async (page, persona) => {
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-SECRET');
      },
    },
    {
      label: 'users-bindings',
      path: '/users',
      prepare: async (page) => {
        await page.getByRole('tab', { name: 'Bindings' }).click({ timeout: 25_000 });
        await visible(page, 'QA-TG-BINDING');
      },
      verify: async (page, persona) => {
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-BINDING');
      },
    },
    {
      label: 'plugin-panels',
      path: '/settings/plugins',
      prepare: async (page, persona) => {
        const inventory = page.getByRole('navigation', { name: /plugins/i }).first();
        for (const [pluginId, name] of [
          ['whatsapp', 'WhatsApp'],
          ['telegram', 'Telegram'],
          ['meta-graph', 'Meta'],
        ] as const) {
          await inventory
            .getByRole('button')
            .filter({ has: page.getByText(name, { exact: true }) })
            .click({ timeout: 25_000 });
          if (pluginId === 'whatsapp' && persona.state === 'off') {
            await expect(page.locator('[data-plugin-off-row="whatsapp"]')).toBeVisible({
              timeout: 25_000,
            });
          } else {
            await expect(
              page
                .locator('iframe[title="Plugin: ' + pluginId + '"]')
                .contentFrame()
                .getByRole('heading', { name: 'QA channel controls' }),
            ).toBeVisible({ timeout: 25_000 });
          }
          if (persona.state === 'off') await scanWhatsAppOff(page);
        }
      },
    },
    {
      label: 'new-notification-rule',
      path: '/settings/notifications',
      prepare: async (page, persona) => {
        await visible(page, 'QA-TG-RULE-ENABLED');
        if (persona.state === 'off') {
          await expect(page.locator('[data-plugin-still-sends]')).toHaveCount(2, {
            timeout: 25_000,
          });
        } else {
          await visible(page, 'QA-ON-WA-RULE-ENABLED');
          await visible(page, 'QA-ON-WA-RULE-DISABLED');
        }
        await expect(page.getByRole('heading', { name: 'New rule' })).toBeVisible({
          timeout: 25_000,
        });
        await expect(button(page, 'Create rule')).toBeVisible({ timeout: 25_000 });
      },
    },
    {
      label: 'provision-form',
      platform: true,
      path: '/settings/provision?server=' + serverId,
      preflight: async (base, persona) => {
        // The form would check SSH automatically if a host were already configured.
        assert(persona.platformContext, 'Synthetic platform administrator context');
        const response = await persona.platformContext.request.get(
          base + '/api/servers/' + serverId + '/provision/config',
        );
        assert.equal(response.status(), 200, 'local provisioning fixture config status');
        const payload = await response.json();
        assert(
          payload.ok && !payload.config?.sshHost,
          'the provisioning fixture must have no SSH target',
        );
      },
      prepare: async (page) => {
        await visible(page, 'SSH Connection');
        await expect(page.getByRole('checkbox', { name: 'Telegram' })).toBeVisible({
          timeout: 25_000,
        });
      },
      verify: async (page, persona) => {
        const whatsapp = page.getByRole('checkbox', { name: 'WhatsApp' });
        if (persona.state === 'on') await expect(whatsapp).toBeVisible({ timeout: 25_000 });
        else await expect(whatsapp).toHaveCount(0);
      },
    },
    {
      label: 'reminder-senders',
      path: '/scheduling/reminders',
      prepare: async (page) => {
        await expect(
          button(page, 'QA-TG-ACCOUNT'),
          'worker-target Telegram sender catalog',
        ).toBeVisible({ timeout: 25_000 });
      },
      verify: async (page, persona) => {
        if (persona.state === 'off') {
          await expect(page.locator('[data-plugin-still-sends]')).toBeVisible({ timeout: 25_000 });
          await expect(button(page, 'QA-OFF-WA-ACCOUNT')).toHaveCount(0);
        } else {
          await expect(button(page, 'QA-ON-WA-ACCOUNT')).toBeVisible({ timeout: 25_000 });
        }
      },
    },
    {
      label: 'crm-origin',
      path: '/crm',
      roles: ['admin', 'member'],
      prepare: async (page) => {
        await expect(page.locator('[data-plugin-record="crm-channel-widget"]')).toBeVisible({
          timeout: 25_000,
        });
        await page
          .locator('[title^="Where tracked leads first came from"]')
          .hover({ timeout: 25_000 });
      },
    },
    {
      label: 'crm-account-picker',
      path: '/crm/settings?tab=channels',
      prepare: async (page, persona) => {
        await visible(page, 'Linked accounts');
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-ACCOUNT');
        await page.getByRole('button', { name: 'Add', exact: true }).click({ timeout: 25_000 });
        await visible(page, 'Add a linked account');
      },
    },
    {
      label: 'crm-contact-tabs',
      path: '/crm/' + id(state, 'contact'),
      roles: ['admin', 'member'],
      prepare: async (page, persona) => {
        for (const channel of ['whatsapp', 'telegram']) {
          await page.getByRole('button', { name: channel, exact: true }).click({ timeout: 25_000 });
          await expect(page.locator('[data-plugin-record="message-history"]')).toBeVisible({
            timeout: 25_000,
          });
          const composer = page.locator('[data-composer-channel="' + channel + '"]');
          if (channel === 'whatsapp' && persona.state === 'off') {
            await expect(composer).toHaveCount(0);
            await visible(page, /channel is off/i);
          } else {
            await expect(composer).toHaveCount(1, { timeout: 25_000 });
            await expect(composer.getByRole('textbox')).toBeEnabled({ timeout: 25_000 });
          }
          if (persona.state === 'off') await scanWhatsAppOff(page);
        }
      },
    },
    {
      label: 'door-follow-up',
      path: '/crm/doors/' + id(state, 'door'),
      prepare: (page) =>
        expect(page.getByRole('region', { name: 'Automatic follow-up' })).toBeVisible({
          timeout: 25_000,
        }),
      verify: async (page, persona) => {
        const panel = page.getByRole('region', { name: 'Automatic follow-up' });
        if (persona.state === 'off')
          await expect(panel.locator('[data-plugin-still-sends]')).toBeVisible({ timeout: 25_000 });
        else await expect(panel.getByText('Send follow-up')).toBeVisible({ timeout: 25_000 });
      },
    },
    {
      label: 'flow-palette-and-handoff',
      path: '/flow-editor/' + id(state, 'flow'),
      prepare: async (page, persona) => {
        await visible(page, 'QA-TG-PALETTE');
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-PALETTE');
        const handoff = page.locator('.svelte-flow__node').filter({ hasText: 'QA Human Handoff' });
        await handoff.getByRole('button', { name: 'Configure handoff' }).click({ timeout: 25_000 });
        await visible(page, 'Owners (claim candidates)');
      },
    },
    {
      label: 'team-link-identity',
      path: '/users',
      platform: true,
      preflight: async (base, persona) => {
        assert(persona.platformContext, 'Synthetic platform administrator context');
        const response = await persona.platformContext.request.get(base + '/api/users');
        assert.equal(response.status(), 200, 'Platform user roster fixture status');
        const { users } = await response.json();
        assert(
          users.some((user: { email: string }) => user.email === identityFixtureEmail(persona)),
          'Expected synthetic member in the platform user roster',
        );
      },
      prepare: async (page, persona) => {
        const row = page.getByRole('row').filter({ hasText: identityFixtureEmail(persona) });
        const roster = page.getByRole('grid', { name: 'Team', exact: true });
        await expect(roster).toBeVisible({ timeout: 25_000 });
        for (let position = 0; !(await row.count()) && position < 12; position++) {
          const moved = await roster.evaluate((element) => {
            const before = element.scrollTop;
            element.scrollTop += element.clientHeight;
            return element.scrollTop !== before;
          });
          if (!moved) break;
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
          );
        }
        await row.getByRole('button', { name: 'Expand', exact: true }).click({ timeout: 25_000 });
        await button(page, /Link identity/).click({ timeout: 25_000 });
        await expect(
          page.getByRole('combobox', { name: 'Channel' }).locator('option[value="telegram"]'),
        ).toHaveCount(1, { timeout: 25_000 });
      },
      verify: async (page, persona) => {
        await expect(
          page.getByRole('combobox', { name: 'Channel' }).locator('option[value="whatsapp"]'),
        ).toHaveCount(persona.state === 'on' ? 1 : 0);
      },
    },
    {
      label: 'connections',
      path: '/account/connections',
      roles: ['admin', 'member', 'staff'],
      prepare: (page) =>
        expect(page.locator('[data-channel="telegram"]').first()).toBeVisible({ timeout: 25_000 }),
    },
    ...['/plugins/whatsapp', '/channels/whatsapp', '/channels/whatsapp/diagnostics'].map(
      (path): SpecialPage => ({
        label: 'direct-' + path,
        path,
        roles: ['admin', 'member'],
        status: (persona) => (persona.state === 'off' ? 404 : 200),
        prepare: (page) => expect(page.locator('main').first()).toBeVisible({ timeout: 25_000 }),
      }),
    ),
  ];
}

type LayoutData = RouteGuardContext & {
  user: { id: string; role: 'admin' | 'user' };
  activeOrgId: string;
  activeOrgKind: 'business';
  orgApps: RouteGuardContext['apps'];
  navConfig: NavConfig;
  entitlements: { features: string[] };
  permissions: { permissions: string[]; pageRules?: Record<string, boolean> };
};

async function manifestCells(base: string, persona: Persona, compareLegacy: boolean) {
  const preflight = await persona.context.newPage();
  let data: LayoutData | undefined;
  const path = persona.role === 'staff' ? '/account/connections' : '/crm';
  try {
    const packet = preflight
      .waitForResponse(
        (response) =>
          response.ok() && new URL(response.url()).pathname.endsWith(path + '/__data.json'),
        { timeout: 20_000 },
      )
      .catch(() => null);
    assert.equal(
      (await preflight.goto(base + path))?.status(),
      200,
      'signed-in persona layout document',
    );
    const response = await packet;
    assert(response, 'Authenticated browser layout data was not observed');
    const [profileId, orgId] = (response.headers()['x-hub-screen-owner'] ?? '').split('|');
    assert.equal(profileId, persona.profileId, 'layout preflight owner profile');
    assert.equal(orgId, persona.orgId, 'layout preflight owner organization');
    data = (await decodePageBranches(await response.text())).find((branch) =>
      Object.hasOwn(branch, 'permissions'),
    ) as LayoutData | undefined;
  } finally {
    await preflight.close();
  }
  assert(data, 'layout did not supply effective permissions');
  assert.equal(data.user.id, persona.profileId, 'authenticated layout profile');
  assert.equal(data.activeOrgId, persona.orgId);
  assert.equal(data.activeOrgKind, 'business');
  const grants = new Set(data.permissions.permissions);
  const access = {
    authenticated: true,
    role: data.user.role,
    permissions: grants,
    orgCapabilities: grants,
  };
  const availability = {
    kind: data.activeOrgKind,
    moduleStates: data.moduleStates,
    features: data.entitlements.features,
    apps: data.orgApps,
  };
  const admitted = (path: string) =>
    !isAppRouteBlocked(path, availability) &&
    (data.permissions.pageRules?.[path] ?? decideRouteAccess(path, access).allowed);
  assert(grants.has('crm:view') === (persona.role !== 'staff'), 'fixture CRM grant');
  if (persona.role === 'admin') {
    assert(grants.has('settings:manage') && grants.has('users:manage'), 'fixture admin grants');
    for (const route of ['/crm', '/flow-editor', '/scheduling/reminders', '/settings/plugins']) {
      assert(admitted(route), 'fixture admin admission for ' + route);
    }
    if (!compareLegacy) {
      // The legacy comparison predates the scoped inventory response.
      const inventory = await persona.context.request.get(base + '/api/plugins/ui-list');
      assert.equal(inventory.status(), 200, 'fixture Settings gateway inventory status');
      const gateway = await inventory.json();
      assert.equal(gateway.orgId, persona.orgId);
      assert.equal(gateway.buildChannel, 'dev');
      assert(
        typeof gateway.gatewayId === 'string' && gateway.gatewayId,
        'fixture Settings gateway ID',
      );
      assert(
        Array.isArray(gateway.entries) &&
          gateway.entries.some((entry: { pluginId?: string }) => entry.pluginId === 'telegram'),
        'fixture working Settings gateway inventory',
      );
    }
  }

  // The signed-in layout supplies the tenant's admitted moved-main routes.
  const sections = [
    ...data.navConfig.sections,
    ...Object.entries(data.navConfig.builtinSections).map(([slug, pages]) => ({ slug, pages })),
  ];
  const movedPaths = sections
    .flatMap(({ slug, pages }) =>
      pages
        .filter((page) => page.kind === 'main')
        .map((page) => ({ target: page.target, instance: `/${slug}/${page.slug}~${page.id}` })),
    )
    .sort((a, b) => b.target.length - a.target.length);
  const actualDestination = (target: string) => {
    const [path, query] = target.split('?');
    const moved = movedPaths.find(({ target }) => path === target || path.startsWith(target + '/'));
    const destination = moved ? moved.instance + path.slice(moved.target.length) : path;
    return query ? destination + '?' + query : destination;
  };
  const excluded: { path: string; reason: string }[] = [];
  const cells = ROUTE_DESIGN_MANIFEST.flatMap((route): Cell[] => {
    if (
      route.pattern.includes('[') ||
      route.pattern === '/settings/pulse' ||
      route.family === 'public-auth'
    )
      return [];
    if (!admitted(route.pattern)) {
      excluded.push({ path: route.pattern, reason: 'module availability or route authority' });
      return [];
    }
    if (route.kind === 'redirect') {
      const locations = [route.target, ...(route.alternates ?? [])].filter((path) =>
        admitted(path.split('?')[0]),
      );
      if (!locations.length) {
        excluded.push({
          path: route.pattern,
          reason: 'redirect target requires additional route authority',
        });
        return [];
      }
      return [
        {
          label: 'manifest',
          path: route.pattern,
          status: 200,
          destinations: locations,
          landings: locations.map(actualDestination),
        },
      ];
    }
    const status =
      persona.state === 'off' &&
      ['/channels/whatsapp', '/channels/whatsapp/diagnostics'].includes(route.pattern)
        ? 404
        : 200;
    // Marketplace's loader resolves the entry to Plugins. Qualify that
    // destination rather than accepting the entry's loading shell.
    const clientRedirect = route.pattern === '/marketplace' ? '/marketplace/plugins' : undefined;
    const destination = actualDestination(clientRedirect ?? route.pattern);
    return [
      {
        label: 'manifest',
        path: route.pattern,
        status,
        clientRedirect,
        landings: destination === route.pattern ? undefined : [destination],
        ...manifestControls(route.pattern, persona),
      },
    ];
  });
  return { cells, excluded };
}

function namedCells(persona: Persona): Cell[] {
  return specialPages(persona)
    .filter((cell) => (cell.roles ?? ['admin']).includes(persona.role))
    .map((cell) => ({ ...cell, status: cell.status?.(persona) ?? 200 }));
}

// First wait for the route's own controls. The manifest's network-idle and
// no-busy contract is then enforced independently for every ready destination.
function manifestControls(path: string, persona: Persona): Pick<Cell, 'prepare' | 'verify'> {
  const timeout = 25_000;
  switch (path) {
    case '/agents/autonomous':
      return {
        prepare: (page) => expect(page.locator('#autonomous-page-title')).toBeVisible({ timeout }),
      };
    case '/finances/settings':
      return {
        prepare: (page) =>
          expect(page.locator('#finances-settings-title')).toBeVisible({ timeout }),
      };
    case '/pos/settings':
      return {
        prepare: (page) => expect(page.locator('#pos-settings-title')).toBeVisible({ timeout }),
      };
    case '/stock/entries':
      return {
        prepare: (page) =>
          expect(page.getByRole('heading', { name: 'Stock entries', exact: true })).toBeVisible({
            timeout,
          }),
      };
    case '/socials/settings':
      return {
        prepare: (page) =>
          expect(page.getByRole('heading', { name: 'Ads Settings' })).toBeVisible({ timeout }),
        verify: async (page) => {
          await expect(
            page.getByRole('main').getByRole('link', { name: 'Connect Instagram' }),
          ).toBeVisible();
        },
      };
    case '/scheduling/reminders':
      return {
        prepare: async (page) => {
          await expect(
            page.getByRole('heading', { name: 'Notifications', exact: true }),
          ).toBeVisible({ timeout });
          await expect(button(page, 'Add reminder')).toBeVisible();
        },
        verify: async (page) => {
          if (persona.role !== 'staff') await expect(button(page, 'QA-TG-ACCOUNT')).toBeVisible();
          if (persona.state === 'off') {
            await expect(page.locator('[data-plugin-still-sends]')).toBeVisible();
            await expect(button(page, 'QA-OFF-WA-ACCOUNT')).toHaveCount(0);
          } else {
            await expect(button(page, 'QA-ON-WA-ACCOUNT')).toBeVisible();
          }
        },
      };
    case '/channels/whatsapp':
      return persona.state === 'on'
        ? {
            prepare: async (page) => {
              await expect(page.locator('#wa-chat-title')).toBeVisible({ timeout });
              // Observe the default all-account list; do not select an account/chat.
              await expect(
                page
                  .getByRole('navigation', { name: 'Chats', exact: true })
                  .locator('.wa-row-name')
                  .filter({ hasText: /^QA-ON-WA-PEER-/ })
                  .first(),
              ).toBeVisible({ timeout });
            },
            verify: (page) => expect(button(page, 'New chat')).toBeVisible({ timeout }),
          }
        : {};
    default:
      if (path.startsWith('/workforce')) {
        const headings: Record<string, string> = {
          '/workforce': 'Dashboard',
          '/workforce/activity': 'Activity',
          '/workforce/approvals': 'Approvals',
          '/workforce/costs': 'Costs',
          '/workforce/goals': 'Goals',
          '/workforce/inbox': 'Inbox',
          '/workforce/issues': 'Issues',
          '/workforce/org': 'Org chart',
          '/workforce/portfolios': 'Portfolios',
          '/workforce/projects': 'Projects',
          '/workforce/reliability': 'Reliability',
          '/workforce/settings': 'Workforce settings',
          '/workforce/settings/agents': 'Agents',
          '/workforce/welcome': 'Workforce unavailable',
        };
        assert(headings[path], 'Explicit Workforce destination readiness for ' + path);
        return {
          prepare: async (page) => {
            await expect(page.locator('#main-content')).toBeVisible({ timeout });
            await expect(
              page
                .locator('#main-content')
                .getByRole('heading', { name: headings[path], exact: true }),
            ).toBeVisible({ timeout });
            await expect(
              page.getByText('Workforce backend unavailable', { exact: true }),
            ).toHaveCount(0);
          },
        };
      }
      return {};
  }
}

async function visitCell(options: Options, persona: Persona, cell: Cell, result: CellResult) {
  const { base, scan, screenshot } = options;
  const context = cell.platform ? (persona.platformContext ?? persona.context) : persona.context;
  const page = await context.newPage();
  const screenshotName =
    'manifest-' +
    result.persona +
    '-' +
    cell.label.replaceAll('/', '-') +
    '-' +
    cell.path.replace(/[^a-z0-9]+/g, '-');
  const pending = new Map<Request, string>();
  const clientErrors: string[] = [];
  const consoleErrors: string[] = [];
  const reads = new Map<string, { count: number; statuses: Record<string, number> }>();
  const pendingAll = new Map<Request, { url: string; type: string; since: number }>();
  const recent: Array<{ at: number; event: string; url: string }> = [];
  const dataPackets: Array<{ url: string; type?: unknown; location?: unknown; nodes?: unknown[] }> =
    [];
  const safeUrl = (raw: string) => {
    const url = new URL(raw);
    for (const key of ['token', 'access_token', 'apikey'])
      if (url.searchParams.has(key)) url.searchParams.set(key, '[redacted]');
    return url.href;
  };
  if (options.diagnostics) {
    await page.addInitScript(() => {
      const nativeReads: Array<{
        url: string;
        at: number;
        stack: string;
        headersAt?: number;
        status?: number;
        contentLength?: string | null;
        consumerAt?: number;
        completedAt?: number;
        error?: string;
        response?: WeakRef<Response>;
      }> = [];
      Object.assign(window, {
        pluginProofNativeReads: () =>
          nativeReads.map(({ response, ...entry }) => {
            const live = response?.deref();
            return { ...entry, bodyUsed: live?.bodyUsed, responseCollected: !!response && !live };
          }),
      });
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        if (
          url.pathname !== '/api/messages' ||
          url.searchParams.get('view') !== 'conversations' ||
          url.searchParams.get('scope') !== 'whatsapp'
        )
          return nativeFetch(input, init);
        const entry: (typeof nativeReads)[number] = {
          url: url.pathname + url.search,
          at: Date.now(),
          stack: new Error('native read').stack?.slice(0, 1800) ?? '',
        };
        if (nativeReads.length < 12) nativeReads.push(entry);
        const response = await nativeFetch(input, init);
        // Observing consumption must not keep an otherwise discarded response alive.
        entry.response = new WeakRef(response);
        entry.headersAt = Date.now();
        entry.status = response.status;
        entry.contentLength = response.headers.get('content-length');
        const json = response.json.bind(response);
        response.json = async () => {
          entry.consumerAt = Date.now();
          try {
            const value: unknown = await json();
            entry.completedAt = Date.now();
            return value;
          } catch (error) {
            entry.error = error instanceof Error ? error.name : 'read error';
            throw error;
          }
        };
        return response;
      };
      const trace: Array<{ method: string; url: string; stack: string }> = [];
      Object.assign(window, { pluginProofHistory: trace });
      for (const method of ['pushState', 'replaceState'] as const) {
        const original = history[method].bind(history);
        history[method] = (state: unknown, title: string, url?: string | URL | null) => {
          if (trace.length < 30)
            trace.push({
              method,
              url: url == null ? '' : String(url),
              stack: new Error('history cause').stack ?? '',
            });
          return original(state, title, url);
        };
      }
    });
  }
  const readKey = (request: Request) => {
    const url = new URL(request.url());
    return request.method() + ' ' + url.pathname + url.search;
  };
  page.on('request', (request) => {
    if (options.diagnostics) {
      const url = safeUrl(request.url());
      pendingAll.set(request, { url, type: request.resourceType(), since: performance.now() });
      recent.push({ at: performance.now(), event: 'start', url });
      if (recent.length > 40) recent.shift();
    }
    const url = new URL(request.url());
    if (url.origin === base) {
      pending.set(request, url.pathname + url.search);
      if (url.pathname.startsWith('/api/') || url.pathname.endsWith('/__data.json')) {
        const key = readKey(request);
        const value = reads.get(key) ?? { count: 0, statuses: {} };
        value.count++;
        reads.set(key, value);
      }
    }
  });
  page.on('response', (response) => {
    const value = reads.get(readKey(response.request()));
    if (value) value.statuses[response.status()] = (value.statuses[response.status()] ?? 0) + 1;
    if (options.diagnostics && new URL(response.url()).pathname.endsWith('/__data.json')) {
      void response
        .text()
        .then((body) => {
          try {
            const packet = JSON.parse(body.split('\n')[0]) as {
              type?: unknown;
              location?: unknown;
              nodes?: Array<{ type?: unknown }>;
            };
            dataPackets.push({
              url: safeUrl(response.url()),
              type: packet.type,
              location: packet.location,
              nodes: packet.nodes?.map((node) => node?.type),
            });
          } catch {
            dataPackets.push({ url: safeUrl(response.url()), type: 'unparsed' });
          }
        })
        .catch(() => {});
    }
  });
  page.on('console', (message) => {
    if (message.type() === 'error' && consoleErrors.length < 12)
      consoleErrors.push(message.text().slice(0, 400));
  });
  const finished = (request: Request) => {
    pending.delete(request);
    if (options.diagnostics) {
      pendingAll.delete(request);
      recent.push({ at: performance.now(), event: 'finish', url: safeUrl(request.url()) });
      if (recent.length > 40) recent.shift();
    }
  };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  page.on('pageerror', (error) =>
    clientErrors.push(error.name + ': ' + error.message.split('\n')[0]),
  );

  let phase: NonNullable<CellResult['phase']> = 'preflight';
  // page.evaluate has no timeout of its own: a wedged renderer would hang the whole run.
  const wedged = setTimeout(() => void page.close().catch(() => {}), 180_000);
  try {
    await cell.preflight?.(base, persona);
    const connectedWorkforce =
      cell.path.startsWith('/workforce') && cell.path !== '/workforce/welcome';
    const workforceData = connectedWorkforce
      ? page
          .waitForResponse(
            (response) => {
              const url = new URL(response.url());
              return (
                response.ok() &&
                canonicalPath(url.pathname.replace(/\/__data\.json$/, '')) === cell.path &&
                url.pathname.endsWith('/__data.json')
              );
            },
            { timeout: 25_000 },
          )
          .catch(() => null)
      : null;
    phase = 'navigation';
    const response = await page.goto(base + cell.path, {
      waitUntil: 'domcontentloaded',
      timeout: 25_000,
    });
    result.status = response?.status();
    const destinations =
      cell.landings ?? cell.destinations ?? (cell.clientRedirect ? [cell.clientRedirect] : []);
    if (destinations.length) {
      phase = 'redirect';
      await page.waitForURL(
        (url) =>
          url.origin === base && destinations.includes(canonicalPath(url.pathname) + url.search),
        { timeout: 18_000 },
      );
    }
    const assertDestination = () => {
      const url = new URL(page.url());
      result.landed = canonicalPath(url.pathname);
      assert.equal(url.origin, base, 'fixture destination origin');
      const reason = url.searchParams.get('reason');
      assert(!reason || !cell.path.startsWith('/workforce'), 'connected Workforce destination');
      assert(
        destinations.length
          ? destinations.includes(result.landed + url.search)
          : result.landed + (cell.path.includes('?') ? url.search : '') === cell.path,
        'fixture destination',
      );
    };
    phase = 'response';
    assert.equal(result.status, cell.status, 'fixture HTTP status');
    assertDestination();
    if (cell.status === 200) {
      phase = 'readiness';
      if (cell.prepare) {
        await cell.prepare(page, persona);
      }
      // Background shell requests count too. Retain the literal readiness
      // contract after any route-specific preparation.
      if (cell.label === 'manifest' || !cell.prepare)
        await page.waitForLoadState('networkidle', { timeout: 25_000 });
      await ready(page);
      if (workforceData) {
        const response = await workforceData;
        assert(response, 'connected Workforce page data');
        const gate = (await decodePageBranches(await response.text())).find((branch) =>
          Object.hasOwn(branch, 'workforceAvailable'),
        );
        assert.equal(gate?.companyId, persona.orgId, 'connected synthetic company scope');
        assert.equal(gate?.workforceAvailable, true, 'connected Workforce availability');
        assert.deepEqual(clientErrors, [], 'connected Workforce client errors');
        result.connectedCompanyId = persona.orgId;
      }
      phase = 'response';
      assertDestination();
      phase = 'control';
      await cell.verify?.(page, persona);
      phase = 'scan';
      if (persona.state === 'off') await scan(page);
      phase = 'screenshot';
      if (cell.prepare || cell.verify) await screenshot(page, screenshotName);
    }
  } catch (cause) {
    result.issue = (cause instanceof Error ? cause.message : 'Unknown fixture error').split(
      '\n',
    )[0];
    result.phase = phase;
    const actual = new URL(page.url());
    const requests = [...new Set(pending.values())].slice(0, 8);
    result.detail = JSON.stringify({
      location: actual.origin === base ? actual.pathname : actual.origin,
      pending: requests,
      pageErrors: clientErrors.slice(0, 4),
      consoleErrors,
      reads: Object.fromEntries(reads),
      diagnostics: options.diagnostics
        ? {
            pending: [...pendingAll.values()],
            recent,
            dataPackets,
            nativeReads: await page
              .evaluate(() =>
                (
                  window as Window & { pluginProofNativeReads?: () => unknown }
                ).pluginProofNativeReads?.(),
              )
              .catch(() => []),
            history: await page
              .evaluate(
                () => (window as Window & { pluginProofHistory?: unknown[] }).pluginProofHistory,
              )
              .catch(() => []),
          }
        : undefined,
      busy: await page
        .locator('[aria-busy="true"]')
        .evaluateAll((elements) =>
          elements.map((element) => ({
            tag: element.tagName,
            id: element.id,
            role: element.getAttribute('role'),
            text: element.textContent?.trim().slice(0, 100),
          })),
        )
        .catch(() => []),
      assertion: cause instanceof Error ? cause.message : String(cause),
      actual:
        cause instanceof assert.AssertionError && typeof cause.actual === 'number'
          ? cause.actual
          : undefined,
    });
    if (phase !== 'preflight')
      await screenshot(page, 'failed-' + screenshotName).catch(() => undefined);
  } finally {
    if (options.diagnostics && !result.issue)
      result.detail = JSON.stringify({
        diagnostics: {
          nativeReads: await page
            .evaluate(() =>
              (
                window as Window & { pluginProofNativeReads?: () => unknown }
              ).pluginProofNativeReads?.(),
            )
            .catch(() => []),
          pending: [...pendingAll.values()],
          recent,
        },
      });
    clearTimeout(wedged);
    await page.close();
  }
}

export async function qualifyPageMatrix(
  options: Options,
  comparison?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const { base, personas, report } = options;
  const results: CellResult[] = [];
  const visitPersona = async (persona: Persona) => {
    const personaName = persona.state + '-' + persona.role;
    const selected = comparison?.get(personaName);
    if (comparison && !selected) return;
    let map: Cell[];
    try {
      const layout = await manifestCells(base, persona, comparison !== undefined);
      map = persona.state === 'on' && persona.role === 'member' ? [] : layout.cells;
      if (selected) map = map.filter(({ path }) => selected.has('manifest:' + path));
      report('W0 browser persona admission ' + personaName, {
        scanned: map.length,
        excluded: layout.excluded,
      });
    } catch (cause) {
      const issue =
        cause instanceof Error
          ? cause.message.split('\n')[0]
          : 'Could not confirm signed-in persona';
      const failed: CellResult = {
        persona: personaName,
        label: 'preflight',
        path: '/home',
        phase: 'preflight',
        issue,
      };
      results.push(failed);
      report('W0 browser page cell', failed);
      process.stderr.write(personaName + ' preflight: ' + issue + '\n');
      return;
    }
    const named = namedCells(persona).filter((cell) => !selected || selected.has(cell.label));
    const cells = [...named, ...map];
    validatePageCells(
      cells.map(({ path, status, destinations }) => ({
        path: path.split('?')[0],
        status,
        destinations,
        state: persona.state,
      })),
    );
    for (const cell of cells) {
      const result: CellResult = { persona: personaName, label: cell.label, path: cell.path };
      await visitCell(options, persona, cell, result);
      // A cold Vite transform can leave the document blank until its module graph
      // is warm. Retry readiness in a fresh document and keep the first receipt.
      const retryManifestReadiness =
        cell.label === 'manifest' && cell.prepare && result.phase === 'readiness';
      const retryNavigationTimeout =
        !cell.prepare &&
        result.issue?.includes('Timeout') &&
        (result.phase === 'navigation' ||
          result.phase === 'redirect' ||
          result.phase === 'readiness');
      if (result.issue && (retryManifestReadiness || retryNavigationTimeout)) {
        const first = { issue: result.issue, phase: result.phase, detail: result.detail };
        const retry: CellResult = { persona: personaName, label: cell.label, path: cell.path };
        await visitCell(options, persona, cell, retry);
        results.push({ ...retry, firstAttempt: first });
      } else {
        results.push(result);
      }
      const completed = results.at(-1)!;
      if (completed.issue)
        process.stderr.write(
          completed.persona + ' ' + completed.path + ': ' + completed.issue + '\n',
        );
      report('W0 browser page cell', completed);
    }
    const personaResults = results.filter((cell) => cell.persona === personaName);
    process.stdout.write(
      personaName +
        ': checked ' +
        personaResults.length +
        ' pages, ' +
        personaResults.filter((cell) => cell.issue).length +
        ' failures\n',
    );
  };
  for (let offset = 0; offset < personas.length; offset += 2) {
    await Promise.all(personas.slice(offset, offset + 2).map(visitPersona));
  }
  const failed = results.filter((cell) => cell.issue);
  report('W0 page inventory by signed-in persona', { cells: results, failed: failed.length });
  assert.equal(
    failed.length,
    0,
    failed.map(({ persona, path, issue }) => persona + ' ' + path + ' ' + issue).join('\n'),
  );
}
