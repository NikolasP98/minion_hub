import { describe, it, expect, vi, afterEach } from 'vitest';
import { getDynamicPluginsSections } from '$lib/components/layout/sections';
import * as nav from './plugin-nav.svelte';
import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';

const env = vi.hoisted(() => ({ browser: true }));
vi.mock('$app/environment', () => ({
  get browser() {
    return env.browser;
  },
}));

const scope = { orgId: 'org-a', buildChannel: 'dev' as const, gatewayId: 'gw-a' };
const waEntry = {
  pluginId: 'whatsapp',
  title: 'WhatsApp',
  description: '',
  slot: 'plugins.controlCenter',
  entrypoint: 'wa.html',
} as const;
const tgEntry = { ...waEntry, pluginId: 'telegram', title: 'Telegram', entrypoint: 'tg.html' };

function reply(
  gatewayId: string,
  off: string[] | null,
  entries: readonly PluginUiManifestOccupant[] = [waEntry, tgEntry],
  error?: string,
) {
  return Response.json({ orgId: scope.orgId, gatewayId, buildChannel: 'dev', off, entries, error });
}

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Spec 208 plugin refresh scope', () => {
  afterEach(() => {
    env.browser = true;
    nav.resetPluginNav?.();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('hides only the WhatsApp Inbox kinds, while WhatsApp is off or the view has no gateway', () => {
    const hidden = () =>
      ['channel.whatsapp_logged_out', 'stock.low'].map((kind) => nav.isInboxKindHidden(kind));
    for (const [gatewayId, off, expected] of [
      ['gw-1', null, false],
      ['gw-1', ['whatsapp'], true],
      ['gw-1', ['telegram'], false],
      [null, [], true],
      [null, null, false],
    ] as const) {
      nav.resetPluginNav();
      nav.seedPluginNav({ ...scope, gatewayId }, off, { crmView: true, simulation: false });
      expect(hidden()).toEqual([expected, false]);
    }
  });

  it('starts a new Inbox view for another viewer, organization, channel or gateway only', () => {
    const to = (change: object, off: string[] | null = [], viewer = 'ana') => {
      const before = nav.pluginNavState.inboxView;
      nav.seedPluginNav({ ...scope, ...change }, off, { crmView: true, simulation: false, viewer });
      return nav.pluginNavState.inboxView - before;
    };
    expect(to({})).toBe(0);
    // A failed switch read names no gateway: still the same view.
    expect(to({ gatewayId: null }, null)).toBe(0);
    expect(to({}, ['whatsapp'])).toBe(0);
    expect(to({ gatewayId: 'gw-b' })).toBe(1);
    expect(to({ gatewayId: null })).toBe(1);
    expect(to({ buildChannel: 'prd', gatewayId: null }, null)).toBe(1);
    expect(to({ buildChannel: 'prd' })).toBe(0);
    expect(to({ buildChannel: 'prd', orgId: 'org-b' })).toBe(1);
    expect(to({ buildChannel: 'prd', orgId: 'org-b' }, [], 'ben')).toBe(1);
  });

  it('runs one fresh read after a hint arrives during an older request', async () => {
    const first = defer<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(reply('gw-a', ['whatsapp']));
    vi.stubGlobal('fetch', fetchMock);
    nav.seedPluginNav(scope, [], { crmView: true, simulation: false });
    const older = nav.refreshPluginNav();
    const hint = nav.refreshPluginNav('background');
    first.resolve(reply('gw-a', []));
    await Promise.all([older, hint]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(nav.isPluginOff('whatsapp')).toBe(true);
  });

  it('applies committed Off immediately when only inventory failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(reply('gw-a', []))
        .mockResolvedValueOnce(reply('gw-a', ['whatsapp'], [], 'plugin_inventory_unavailable')),
    );
    nav.seedPluginNav(scope, [], { crmView: true, simulation: false });
    await nav.refreshPluginNav();
    await nav.refreshPluginNav();
    expect(nav.isPluginOff('whatsapp')).toBe(true);
    expect(nav.pluginNavState.controlCenters.map((entry) => entry.pluginId)).toEqual(['telegram']);
  });

  it('fences overlapping reads and drops old inventory when a gateway changes', async () => {
    const first = defer<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply('gw-a', []))
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(reply('gw-b', ['telegram'], [], 'plugin_inventory_unavailable'));
    vi.stubGlobal('fetch', fetchMock);
    nav.seedPluginNav(scope, [], { crmView: true, simulation: false });
    await nav.refreshPluginNav();
    const former = nav.refreshPluginNav();
    nav.seedPluginNav({ ...scope, gatewayId: 'gw-b' }, null, { crmView: true, simulation: false });
    await nav.refreshPluginNav();
    first.resolve(reply('gw-a', []));
    await former;
    expect(nav.pluginNavState.scope?.gatewayId).toBe('gw-b');
    expect(nav.pluginNavState.controlCenters).toEqual([]);
    expect(nav.isPluginOff('telegram')).toBe(true);
  });

  it('does not retry a deliberate failure for staff with known first paint', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(reply('gw-a', null, [], 'plugin_state_unavailable'));
    vi.stubGlobal('fetch', fetchMock);
    nav.seedPluginNav(scope, [], { crmView: false, simulation: false });
    await nav.refreshPluginNav();
    await nav.refreshPluginNav('background');
    await vi.advanceTimersByTimeAsync(65_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(nav.isPluginOff('whatsapp')).toBe(false);
  });

  it('never refreshes a null first paint under simulation', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    nav.seedPluginNav(scope, null, { crmView: true, simulation: true });
    await nav.refreshPluginNav();
    await nav.refreshPluginNav('background');
    await vi.advanceTimersByTimeAsync(65_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(nav.isPluginOff('whatsapp')).toBe(true);
  });

  it('lets staff finish an unknown first paint and stops background retries once known', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply('gw-a', null, [], 'plugin_state_unavailable'))
      .mockResolvedValueOnce(reply('gw-a', ['whatsapp']));
    vi.stubGlobal('fetch', fetchMock);
    nav.seedPluginNav(scope, null, { crmView: false, simulation: false });
    await nav.refreshPluginNav();
    await vi.advanceTimersByTimeAsync(2_001);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(nav.isPluginOff('telegram')).toBe(false);
    await nav.refreshPluginNav('background');
    await vi.advanceTimersByTimeAsync(65_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves Off set identity across reordered and repeated IDs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(reply('gw-a', ['telegram', 'whatsapp', 'telegram'])),
    );
    nav.seedPluginNav(scope, ['whatsapp', 'telegram'], { crmView: true, simulation: false });
    const before = nav.pluginNavState.off;
    await nav.refreshPluginNav();
    expect(nav.pluginNavState.off).toBe(before);
  });

  it('never seeds request data during server rendering, and retired org reads do not revive inventory', async () => {
    env.browser = false;
    nav.seedPluginNav(scope, [], { crmView: true, simulation: false });
    expect(nav.pluginNavState.scope).toBeNull();
    env.browser = true;
    const response = defer<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(response.promise));
    nav.seedPluginNav(scope, [], { crmView: true, simulation: false });
    const formerRead = nav.refreshPluginNav();
    nav.resetPluginNav();
    response.resolve(reply('gw-a', []));
    await formerRead;
    expect(nav.pluginNavState.scope).toBeNull();
    expect(nav.pluginNavState.entries).toEqual([]);
    expect(nav.MODULES_QUERY_KEY('org-a')).not.toEqual(nav.MODULES_QUERY_KEY('org-b'));
  });

  it('W0-9 keeps Socials and the WhatsApp channels navigation when Meta is Off', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(reply('gw-a', ['meta-graph'], [{ ...waEntry, category: 'channel' }])),
    );
    nav.seedPluginNav(scope, ['meta-graph'], { crmView: true, simulation: false }, { ads: true });
    await nav.refreshPluginNav();
    expect(nav.isPluginOff('whatsapp')).toBe(false);
    expect(nav.pluginNavState.controlCenters.map((entry) => entry.pluginId)).toContain('whatsapp');
    const links = getDynamicPluginsSections(
      nav.pluginNavState.controlCenters,
      nav.pluginNavState.enabledByPluginId,
    ).flatMap((section) => section.items.map((item) => item.href));
    expect(links).toEqual(expect.arrayContaining(['/socials', '/channels']));
  });
});

describe('getDynamicPluginsSections', () => {
  it('surfaces built-in CRM under Marketing and Kanban under Operations when no control centers', () => {
    const sections = getDynamicPluginsSections([]);
    // Display order: Marketing (CRM), Operations (Workforce, Scheduling), Finance
    // (builtin Finances), Customer Support (builtin Support).
    expect(sections.map((s) => s.id)).toEqual([
      'plugins:marketing',
      'plugins:operations',
      'plugins:finance',
      'plugins:customer-support',
    ]);
    const marketing = sections.find((s) => s.id === 'plugins:marketing');
    expect(marketing?.label).toBe('Marketing');
    expect(marketing?.items.map((i) => i.href)).toEqual(['/crm', '/socials']);
    expect(marketing?.items[0]?.label).toBe('CRM');
    expect(marketing?.items[1]?.label).toBe('Socials');
    const operations = sections.find((s) => s.id === 'plugins:operations');
    expect(operations?.label).toBe('Operations');
    // No orgKind passed => resolves to 'business', and ORG_KIND_POLICY hides
    // 'pulse' for business orgs (org-kind.ts:9). This list is the BUSINESS view;
    // /pulse is asserted by the personal-kind case, not here.
    expect(operations?.items.map((i) => i.href)).toEqual([
      '/work',
      '/workforce',
      '/scheduling',
      '/stock',
      '/pos',
    ]);
    expect(operations?.items[0]?.label).toBe('My Work');
    expect(operations?.items[1]?.label).toBe('Workforce');
    expect(operations?.items[2]?.label).toBe('Scheduling');
    expect(operations?.items[3]?.label).toBe('Stock');
    const finance = sections.find((s) => s.id === 'plugins:finance');
    expect(finance?.items.map((i) => i.href)).toEqual(['/finances', '/sales', '/memberships']);
    const support = sections.find((s) => s.id === 'plugins:customer-support');
    expect(support?.items.map((i) => i.href)).toEqual(['/support']);
  });

  it('folds channel plugins into a single Channels link under Customer Support, Studio under Branding/Creative', () => {
    const sections = getDynamicPluginsSections([
      {
        pluginId: 'whatsapp',
        slot: 'plugins.controlCenter',
        title: 'WhatsApp',
        description: '',
        entrypoint: 'c.html',
        category: 'channel',
      },
      {
        pluginId: 'studio',
        slot: 'plugins.controlCenter',
        title: 'Studio',
        description: '',
        entrypoint: 'c.html',
        category: 'creative',
      },
      {
        // voice-call is pinned to customer-support via PLUGIN_CATEGORY_OVERRIDES
        // even though its manifest category is "tool".
        pluginId: 'voice-call',
        slot: 'plugins.controlCenter',
        title: 'Voice Call',
        description: '',
        entrypoint: 'c.html',
        category: 'tool',
      },
    ]);
    // Display order: Marketing, Operations, Finance (builtin), Branding/Creative, Customer Support.
    expect(sections.map((s) => s.id)).toEqual([
      'plugins:marketing',
      'plugins:operations',
      'plugins:finance',
      'plugins:creative',
      'plugins:customer-support',
    ]);
    const creative = sections.find((s) => s.id === 'plugins:creative');
    expect(creative?.items[0]?.href).toBe('/plugins/studio');
    const cs = sections.find((s) => s.id === 'plugins:customer-support');
    // builtin Support, then voice-call (pinned via overrides), then the single
    // Channels link (the channels themselves live on the /channels side-menu).
    expect(cs?.items.map((i) => i.href)).toEqual(['/support', '/plugins/voice-call', '/channels']);
    // Channel plugins are NOT a top-level group nor individual nav items.
    expect(sections.some((s) => s.id === 'plugins:channel')).toBe(false);
  });

  it('falls back to the Tools group for entries with no category', () => {
    const sections = getDynamicPluginsSections([
      {
        pluginId: 'x',
        slot: 'plugins.controlCenter',
        title: 'X',
        description: '',
        entrypoint: 'c.html',
      },
    ]);
    const tools = sections.find((s) => s.id === 'plugins:tool');
    expect(tools?.items.map((i) => i.href)).toEqual(['/plugins/x']);
  });

  it('hides a plugin item entirely when disabled for the org', () => {
    const entries = [
      {
        pluginId: 'studio',
        slot: 'plugins.controlCenter' as const,
        title: 'Studio',
        description: '',
        entrypoint: 'c.html',
        category: 'creative' as const,
      },
      {
        pluginId: 'x',
        slot: 'plugins.controlCenter' as const,
        title: 'X',
        description: '',
        entrypoint: 'c.html',
      },
    ];
    const sections = getDynamicPluginsSections(entries, { studio: false, x: true });
    // studio is disabled → its category section is gone entirely (no item).
    expect(sections.some((s) => s.id === 'plugins:creative')).toBe(false);
    // x stays visible.
    expect(sections.find((s) => s.id === 'plugins:tool')?.items.map((i) => i.href)).toEqual([
      '/plugins/x',
    ]);
    // Built-in items (CRM/Kanban) are unaffected by per-org plugin state.
    expect(sections.find((s) => s.id === 'plugins:marketing')?.items[0]?.href).toBe('/crm');
  });

  it('shows the Channels link while any channel is enabled, drops it when all are disabled', () => {
    const entries = [
      {
        pluginId: 'whatsapp',
        slot: 'plugins.controlCenter' as const,
        title: 'WhatsApp',
        description: '',
        entrypoint: 'c.html',
        category: 'channel' as const,
      },
      {
        pluginId: 'telegram',
        slot: 'plugins.controlCenter' as const,
        title: 'Telegram',
        description: '',
        entrypoint: 'c.html',
        category: 'channel' as const,
      },
    ];
    // whatsapp disabled, telegram still on → Channels link present.
    const some = getDynamicPluginsSections(entries, { whatsapp: false });
    const csSome = some.find((s) => s.id === 'plugins:customer-support');
    expect(csSome?.items.some((i) => i.href === '/channels')).toBe(true);

    // all channels disabled → no Channels link.
    const none = getDynamicPluginsSections(entries, { whatsapp: false, telegram: false });
    const csNone = none.find((s) => s.id === 'plugins:customer-support');
    expect(csNone?.items.some((i) => i.href === '/channels')).toBe(false);
  });
});

it('M4 retries partial inventory failure for a CRM viewer and recovers without reviving Off', async () => {
  vi.useFakeTimers();
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(reply('gw-a', ['whatsapp'], [], 'plugin_inventory_unavailable'))
    .mockResolvedValueOnce(reply('gw-a', ['whatsapp'], [], 'plugin_inventory_unavailable'))
    .mockResolvedValueOnce(reply('gw-a', ['whatsapp']));
  vi.stubGlobal('fetch', fetchMock);
  try {
    nav.seedPluginNav(scope, [], { crmView: true, simulation: false });
    await nav.refreshPluginNav();
    expect(nav.isPluginOff('whatsapp')).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(nav.pluginNavState.error).toBeNull();
    expect(nav.pluginNavState.controlCenters.map((entry) => entry.pluginId)).toEqual(['telegram']);
  } finally {
    nav.resetPluginNav();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
