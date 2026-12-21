import assert from 'node:assert/strict';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { canonicalPath } from '../../src/lib/canonical-path';
import { isAppRouteBlocked, type RouteGuardContext } from '../../src/lib/modules/route-guard';
import { decideRouteAccess } from '../../src/lib/routes/route-access-policies';
import { ROUTE_DESIGN_MANIFEST } from '../../src/lib/routes/route-design-manifest';
import { legacyServerIdFor } from './gateway-bootstrap';
import { scanWhatsAppOff } from './plugin-off-visible-labels';
import { decodePageBranches } from './plugin-off-proof';
import { matrixUuid, personaEmail } from './seed/ids';
import { PLUGIN_PROOF_PERSONAS, pluginProofId } from './seed/plugin-off-ids';

type Persona = {
  state: 'on' | 'off';
  role: 'admin' | 'member' | 'staff';
  context: BrowserContext;
  orgId: string;
  profileId: string;
};
type Options = {
  base: string;
  personas: Persona[];
  scan: (page: Page) => Promise<void>;
  screenshot: (page: Page, name: string) => Promise<void>;
  report: (check: string, detail?: unknown) => void;
};

type SpecialPage = {
  label: string;
  path: string;
  prepare: (page: Page, persona: Persona) => Promise<void>;
  preflight?: (base: string, persona: Persona) => Promise<void>;
  roles?: readonly Persona['role'][];
  status?: (persona: Persona) => number;
};
type Cell = {
  label: string;
  path: string;
  destinations?: readonly string[];
  status: number;
  clientRedirect?: string;
  prepare?: SpecialPage['prepare'];
  preflight?: SpecialPage['preflight'];
};

const ready = (page: Page) =>
  expect(page.locator('[aria-busy="true"]').first()).toHaveCount(0, { timeout: 8000 });
const visible = (page: Page, label: string | RegExp) =>
  expect(page.getByText(label).first()).toBeVisible({ timeout: 8000 });
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).first();
const id = (state: Persona['state'], fixture: string) => matrixUuid(pluginProofId(state, fixture));

function specialPages({ state, orgId }: Persona): SpecialPage[] {
  const serverId = encodeURIComponent(legacyServerIdFor(orgId, state === 'on'));
  return [
    {
      label: 'comms-channels',
      path: '/settings?s=comms',
      prepare: async (page) => {
        const panel = page.locator('[role="tabpanel"]:visible');
        await panel
          .getByRole('button', { name: /^Channels\b/ })
          .first()
          .click({ timeout: 8000 });
        await expect(panel.getByRole('button', { name: /^Import/ }).first()).toBeVisible({
          timeout: 8000,
        });
        await expect(panel.getByText('Loading channels...', { exact: true })).toHaveCount(0);
      },
    },
    {
      label: 'agents-bindings',
      path: '/settings?s=agents',
      prepare: async (page, persona) => {
        await visible(page, 'QA-TG-BINDING');
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-BINDING');
      },
    },
    {
      label: 'security-secrets',
      path: '/settings?s=security',
      prepare: async (page, persona) => {
        await visible(page, 'QA-TG-SECRET');
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-SECRET');
      },
    },
    {
      label: 'users-bindings',
      path: '/users',
      prepare: async (page, persona) => {
        await page.getByRole('tab', { name: 'Bindings' }).click({ timeout: 8000 });
        await visible(page, 'QA-TG-BINDING');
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
            .click({ timeout: 8000 });
          if (pluginId === 'whatsapp' && persona.state === 'off') {
            await expect(page.locator('[data-plugin-off-row="whatsapp"]')).toBeVisible({
              timeout: 8000,
            });
          } else {
            await expect(
              page
                .locator('iframe[title="Plugin: ' + pluginId + '"]')
                .contentFrame()
                .getByRole('heading', { name: 'QA channel controls' }),
            ).toBeVisible({ timeout: 8000 });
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
          await expect(page.locator('[data-plugin-still-sends]')).toHaveCount(2, { timeout: 8000 });
        } else {
          await visible(page, 'QA-ON-WA-RULE-ENABLED');
          await visible(page, 'QA-ON-WA-RULE-DISABLED');
        }
        await expect(page.getByRole('heading', { name: 'New rule' })).toBeVisible({
          timeout: 8000,
        });
        await expect(button(page, 'Create rule')).toBeVisible({ timeout: 8000 });
      },
    },
    {
      label: 'provision-form',
      path: '/settings/provision?server=' + serverId,
      preflight: async (base, persona) => {
        // The form would check SSH automatically if a host were already configured.
        const response = await persona.context.request.get(
          base + '/api/servers/' + serverId + '/provision/config',
        );
        assert.equal(response.status(), 200, 'local provisioning fixture config status');
        const payload = await response.json();
        assert(
          payload.ok && !payload.config?.sshHost,
          'the provisioning fixture must have no SSH target',
        );
      },
      prepare: async (page, persona) => {
        await visible(page, 'SSH Connection');
        await expect(page.getByRole('checkbox', { name: 'Telegram' })).toBeVisible({
          timeout: 8000,
        });
        if (persona.state === 'on') {
          await expect(page.getByRole('checkbox', { name: 'WhatsApp' })).toBeVisible({
            timeout: 8000,
          });
        }
      },
    },
    {
      label: 'reminder-senders',
      path: '/scheduling/reminders',
      prepare: async (page, persona) => {
        if (persona.state === 'off') {
          await expect(page.locator('[data-plugin-still-sends]')).toBeVisible({ timeout: 8000 });
          await scanWhatsAppOff(page);
        }
        await expect(
          button(page, 'QA-TG-ACCOUNT'),
          'worker-target Telegram sender catalog',
        ).toBeVisible({ timeout: 8000 });
        if (persona.state === 'on')
          await expect(button(page, 'QA-ON-WA-ACCOUNT')).toBeVisible({ timeout: 8000 });
      },
    },
    {
      label: 'crm-origin',
      path: '/crm',
      roles: ['admin', 'member'],
      prepare: async (page) => {
        await expect(page.locator('[data-plugin-record="crm-channel-widget"]')).toBeVisible({
          timeout: 8000,
        });
        await page
          .locator('[title^="Where tracked leads first came from"]')
          .hover({ timeout: 8000 });
      },
    },
    {
      label: 'crm-account-picker',
      path: '/crm/settings?tab=channels',
      prepare: async (page, persona) => {
        await visible(page, 'Linked accounts');
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-ACCOUNT');
        await page.getByRole('button', { name: 'Add', exact: true }).click({ timeout: 8000 });
        await visible(page, 'Add a linked account');
      },
    },
    {
      label: 'crm-contact-tabs',
      path: '/crm/' + id(state, 'contact'),
      roles: ['admin', 'member'],
      prepare: async (page, persona) => {
        for (const channel of ['whatsapp', 'telegram']) {
          await page.getByRole('button', { name: channel, exact: true }).click({ timeout: 8000 });
          await expect(page.locator('[data-plugin-record="message-history"]')).toBeVisible({
            timeout: 8000,
          });
          const composer = page.locator('[data-composer-channel="' + channel + '"]');
          if (channel === 'whatsapp' && persona.state === 'off') {
            await expect(composer).toHaveCount(0);
            await visible(page, /channel is off/i);
          } else {
            await expect(composer).toHaveCount(1, { timeout: 8000 });
            await expect(composer.getByRole('textbox')).toBeEnabled({ timeout: 8000 });
          }
          if (persona.state === 'off') await scanWhatsAppOff(page);
        }
      },
    },
    {
      label: 'door-follow-up',
      path: '/crm/doors/' + id(state, 'door'),
      prepare: async (page, persona) => {
        const panel = page.getByRole('region', { name: 'Automatic follow-up' });
        if (persona.state === 'off')
          await expect(panel.locator('[data-plugin-still-sends]')).toBeVisible({ timeout: 8000 });
        else await expect(panel.getByText('Send follow-up')).toBeVisible({ timeout: 8000 });
      },
    },
    {
      label: 'flow-palette-and-handoff',
      path: '/flow-editor/' + id(state, 'flow'),
      prepare: async (page, persona) => {
        await visible(page, 'QA-TG-PALETTE');
        if (persona.state === 'on') await visible(page, 'QA-ON-WA-PALETTE');
        const handoff = page.locator('.svelte-flow__node').filter({ hasText: 'QA Human Handoff' });
        await handoff.getByRole('button', { name: 'Configure handoff' }).click({ timeout: 8000 });
        await visible(page, 'Owners (claim candidates)');
      },
    },
    {
      label: 'team-link-identity',
      path: '/team?tab=people',
      prepare: async (page, persona) => {
        const email = personaEmail(
          persona.state === 'on' ? PLUGIN_PROOF_PERSONAS.aMember : PLUGIN_PROOF_PERSONAS.bMember,
        );
        await page.getByRole('row').filter({ hasText: email }).click({ timeout: 8000 });
        await button(page, /Link identity/).click({ timeout: 8000 });
        await expect(page.getByRole('dialog').first()).toBeVisible({ timeout: 8000 });
      },
    },
    {
      label: 'connections',
      path: '/account/connections',
      roles: ['admin', 'member', 'staff'],
      prepare: (page) =>
        expect(page.locator('[data-channel="telegram"]').first()).toBeVisible({ timeout: 8000 }),
    },
    ...['/plugins/whatsapp', '/channels/whatsapp', '/channels/whatsapp/diagnostics'].map(
      (path): SpecialPage => ({
        label: 'direct-' + path,
        path,
        roles: ['admin', 'member'],
        status: (persona) => (persona.state === 'off' ? 404 : 200),
        prepare: (page) => expect(page.locator('main').first()).toBeVisible({ timeout: 8000 }),
      }),
    ),
  ];
}

type LayoutData = RouteGuardContext & {
  user: { id: string; role: 'admin' | 'user' };
  activeOrgId: string;
  activeOrgKind: 'business';
  orgApps: RouteGuardContext['apps'];
  entitlements: { features: string[] };
  permissions: { permissions: string[]; pageRules?: Record<string, boolean> };
};

async function manifestCells(base: string, persona: Persona) {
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
    // The Settings plugin surface uses the leased gateway. The separate
    // platform-only gateway administration page is not part of this persona.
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
      return [{ label: 'manifest', path: route.pattern, status: 200, destinations: locations }];
    }
    const status =
      persona.state === 'off' &&
      ['/channels/whatsapp', '/channels/whatsapp/diagnostics'].includes(route.pattern)
        ? 404
        : 200;
    // Marketplace is a manifest screen that hands off to Plugins in onMount.
    const clientRedirect = route.pattern === '/marketplace' ? '/marketplace/plugins' : undefined;
    return [{ label: 'manifest', path: route.pattern, status, clientRedirect }];
  });
  return { cells, excluded };
}

export async function qualifyPageMatrix(options: Options) {
  const { base, personas, scan, screenshot, report } = options;
  const results: {
    persona: string;
    label: string;
    path: string;
    landed?: string;
    status?: number;
    issue?: string;
  }[] = [];
  const visitPersona = async (persona: Persona) => {
    const personaName = persona.state + '-' + persona.role;
    let map: Cell[];
    try {
      const layout = await manifestCells(base, persona);
      map = persona.state === 'on' && persona.role === 'member' ? [] : layout.cells;
      report('W0 browser persona admission ' + personaName, {
        scanned: map.length,
        excluded: layout.excluded,
      });
    } catch (cause) {
      const issue =
        cause instanceof Error
          ? cause.message.split('\n')[0]
          : 'Could not confirm signed-in persona';
      results.push({ persona: personaName, label: 'preflight', path: '/home', issue });
      process.stderr.write(personaName + ' preflight: ' + issue + '\n');
      return;
    }
    const named = specialPages(persona)
      .filter((cell) => (cell.roles ?? ['admin']).includes(persona.role))
      .map((cell): Cell => ({ ...cell, status: cell.status?.(persona) ?? 200 }));
    const page = await persona.context.newPage();
    try {
      for (const cell of [...named, ...map]) {
        const result = {
          persona: personaName,
          label: cell.label,
          path: cell.path,
        } as (typeof results)[number];
        results.push(result);
        const screenshotName =
          'manifest-' +
          result.persona +
          '-' +
          cell.label.replaceAll('/', '-') +
          '-' +
          cell.path.replace(/[^a-z0-9]+/g, '-');
        let navigationStarted = false;
        try {
          await cell.preflight?.(base, persona);
          navigationStarted = true;
          const response = await page.goto(base + cell.path, {
            waitUntil: 'domcontentloaded',
            timeout: 20_000,
          });
          result.status = response?.status();
          const destinations =
            cell.destinations ?? (cell.clientRedirect ? [cell.clientRedirect] : []);
          if (destinations.length) {
            // These aliases can resolve through the CSR shell. Observe the
            // real browser destination, including the declared query string.
            await page.waitForURL(
              (url) =>
                url.origin === base &&
                destinations.includes(canonicalPath(url.pathname) + url.search),
              { timeout: 12_000 },
            );
          }
          result.landed = canonicalPath(new URL(page.url()).pathname);
          assert.equal(result.status, cell.status, 'fixture HTTP status');
          assert.equal(
            destinations.length
              ? destinations.some((path) => path.split('?')[0] === result.landed)
              : result.landed === cell.path.split('?')[0],
            true,
            'fixture destination',
          );
          if (cell.status === 200) {
            if (cell.prepare) await cell.prepare(page, persona);
            else await page.waitForLoadState('networkidle', { timeout: 12_000 });
            await ready(page);
            if (persona.state === 'off') await scan(page);
            if (cell.prepare) await screenshot(page, screenshotName);
          }
        } catch (cause) {
          result.issue = (cause instanceof Error ? cause.message : 'Unknown fixture error').split(
            '\n',
          )[0];
          process.stderr.write(result.persona + ' ' + result.path + ': ' + result.issue + '\n');
          if (navigationStarted)
            await screenshot(page, 'failed-' + screenshotName).catch(() => undefined);
        }
      }
    } finally {
      await page.close();
    }
    const cells = results.filter((cell) => cell.persona === personaName);
    process.stdout.write(
      personaName +
        ': checked ' +
        cells.length +
        ' pages, ' +
        cells.filter((cell) => cell.issue).length +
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
