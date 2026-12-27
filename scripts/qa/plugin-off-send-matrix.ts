import assert from 'node:assert/strict';
import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { startPluginProofTransport } from './plugin-off-transport';

type Outcome = 'accepted' | 'refused' | 'unknown';
type Order = 'hint-first' | '404-first';
type Surface = 'native' | 'crm' | 'dock';
type Transport = Awaited<ReturnType<typeof startPluginProofTransport>>;
type InventoryWitness = { started: number; finished?: number; stack: string };
declare global {
  interface Window {
    pluginProofInventory: InventoryWitness[];
    pluginProofPageData: { pending: number; settled: number };
  }
}
type Options = {
  base: string;
  nativeUrl: string;
  contactPath: string;
  dockName: string;
  context: BrowserContext;
  switchContext: BrowserContext;
  transport: Transport;
  setWhatsApp: (enabled: boolean) => Promise<void>;
  screenshot: (page: Page, name: string) => Promise<void>;
  report: (check: string, detail?: unknown) => void;
};

const surfaces = ['native', 'crm', 'dock'] as const;
const orders = ['hint-first', '404-first'] as const;
const outcomes = {
  accepted: { status: 200, receipt: 'sent' },
  refused: { status: 422, receipt: 'not_sent' },
  unknown: { status: 202, receipt: 'unknown' },
} as const;

function frames(page: Page, holdHint: boolean) {
  let heldHint: (() => void) | undefined;
  let subscribed = false;
  let deliveredHintAt: number | undefined;
  const joins = new Set<string>();
  const inventoryRequests: number[] = [];
  const deliveredHints: number[] = [];
  let navigations = 0;

  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/plugins/ui-list')
      inventoryRequests.push(performance.now());
    if (request.isNavigationRequest() && request.resourceType() === 'document') navigations++;
  });

  const ready = page.routeWebSocket(
    (url) => url.pathname === '/realtime/v1/websocket',
    (proxy) => {
      const server = proxy.connectToServer();
      proxy.onMessage((message) => {
        try {
          const frame = JSON.parse(message.toString());
          const [ref, topic, event] = Array.isArray(frame)
            ? [frame[1], frame[2], frame[3]]
            : [frame.ref, frame.topic, frame.event];
          if (
            typeof topic === 'string' &&
            topic.includes(':crm-messages:v1:') &&
            event === 'phx_join'
          )
            joins.add(ref);
        } catch {
          /* Pass through transport frames outside the Phoenix JSON control protocol. */
        }
        server.send(message);
      });
      server.onMessage((message) => {
        try {
          const frame = JSON.parse(message.toString());
          const [ref, event, body] = Array.isArray(frame)
            ? [frame[1], frame[3], frame[4]]
            : [frame.ref, frame.event, frame.payload];
          if (event === 'phx_reply' && joins.delete(ref) && body?.status === 'ok')
            subscribed = true;
        } catch {
          /* Binary broadcast frames are matched by the event string below. */
        }
        if (!message.toString().includes('plugins.changed')) return proxy.send(message);
        const deliver = () => {
          deliveredHintAt = performance.now();
          deliveredHints.push(deliveredHintAt);
          proxy.send(message);
        };
        if (holdHint) heldHint = deliver;
        else deliver();
      });
    },
  );

  return {
    ready,
    inventoryRequests,
    deliveredHints,
    get navigations() {
      return navigations;
    },
    get subscribed() {
      return subscribed;
    },
    get deliveredHintAt() {
      return deliveredHintAt;
    },
    get hasHeldHint() {
      return heldHint !== undefined;
    },
    deliver() {
      heldHint?.();
      heldHint = undefined;
    },
  };
}

async function inventoryReady(page: Page) {
  await page.waitForFunction(
    () => {
      const reads = window.pluginProofInventory;
      return reads?.length > 0 && reads.every((read) => read.finished !== undefined);
    },
    undefined,
    { timeout: 20_000 },
  );
  // A page-data refresh re-reads the inventory, and a sent CRM message starts one.
  // Wait until neither has run for 1.5 s, so a read after the switch is not left over.
  await page.waitForFunction(
    () => {
      const quietSince = performance.now() - 1500;
      const { pending, settled } = window.pluginProofPageData;
      return (
        pending === 0 &&
        settled <= quietSince &&
        window.pluginProofInventory.every((read) => (read.finished ?? Infinity) <= quietSince)
      );
    },
    undefined,
    { timeout: 20_000 },
  );
}

async function openComposer(page: Page, surface: Surface, options: Options) {
  const { base, nativeUrl, contactPath, dockName } = options;
  const path =
    surface === 'native' ? nativeUrl : base + (surface === 'crm' ? contactPath : '/home');
  assert.equal((await page.goto(path))?.status(), 200, `${surface} ready document`);
  if (surface === 'crm') await page.getByRole('button', { name: 'whatsapp', exact: true }).click();
  if (surface === 'dock') {
    const dock = page.getByRole('complementary', { name: dockName });
    await dock
      .locator('[data-channel="whatsapp"]')
      .filter({ hasText: /QA-ON-WA-PEER-0\b/ })
      .click();
  }
  const composer = page.locator('[data-composer-channel="whatsapp"]');
  await inventoryReady(page);
  if (surface === 'native') {
    await page.getByText('QA-ON-WA-PEER-0', { exact: true }).first().click();
  }
  await expect(composer, `${surface} initial composer`).toHaveCount(1, { timeout: 20_000 });
  await expect(composer.getByRole('textbox'), `${surface} usable composer`).toBeEnabled();
  return composer;
}

async function submit(composer: Locator, text: string) {
  const input = composer.getByRole('textbox');
  await input.fill(text);
  await composer.page().keyboard.press('Enter');
}

async function qualifyCell(surface: Surface, order: Order, outcome: Outcome, options: Options) {
  const { context, switchContext, transport, setWhatsApp, screenshot, report, contactPath } =
    options;
  const reenableBeforeSettlement = order === '404-first' && outcome === 'accepted';
  const testScopeSwitch = surface === 'dock' && reenableBeforeSettlement;
  const page = await (testScopeSwitch ? switchContext : context).newPage();
  let releaseReads: (() => void) | undefined;
  function waitForReads() {
    const previous = releaseReads;
    if (!previous) return undefined;
    return new Promise<void>((resume) => {
      releaseReads = () => {
        previous();
        resume();
      };
    });
  }
  const label = `${surface}-${order}-${outcome}`;
  const text = `Synthetic admitted ${label}`;
  let phase = 'instrumentation';
  let frameWitness: ReturnType<typeof frames> | undefined;
  let switchStarted: number | undefined;
  let toggleResponseAt: number | undefined;
  let refusalResponseAt: number | undefined;
  let withdrawalVerifiedAt: number | undefined;
  try {
    await page.addInitScript(() => {
      window.pluginProofInventory = [];
      window.pluginProofPageData = { pending: 0, settled: 0 };
      const fetch = window.fetch;
      window.fetch = async (...args) => {
        const path = new URL(
          args[0] instanceof Request ? args[0].url : String(args[0]),
          location.href,
        ).pathname;
        if (path.endsWith('/__data.json')) {
          window.pluginProofPageData.pending++;
          try {
            return await fetch(...args);
          } finally {
            window.pluginProofPageData.pending--;
            window.pluginProofPageData.settled = performance.now();
          }
        }
        if (path !== '/api/plugins/ui-list') return fetch(...args);
        const read = {
          started: performance.now(),
          stack: new Error('inventory cause').stack ?? '',
        } as InventoryWitness;
        window.pluginProofInventory.push(read);
        try {
          return await fetch(...args);
        } finally {
          read.finished = performance.now();
        }
      };
    });
    const live = frames(page, order === '404-first');
    frameWitness = live;
    // Keep background switch and native-thread reads from winning the race
    // with the user's second POST. The POST itself travels to the real Hub.
    if (order === '404-first') {
      await page.route(
        (url) =>
          url.pathname === '/api/plugins/ui-list' ||
          (surface === 'native' &&
            url.pathname === '/api/messages' &&
            (url.searchParams.get('channel') === 'whatsapp' ||
              url.searchParams.get('scope') === 'whatsapp')),
        async (route) => {
          const before = waitForReads();
          if (before) await before;
          const response = await route.fetch({ maxRedirects: 0 });
          // A read already in flight can return after the switch is committed.
          const after = waitForReads();
          if (after) await after;
          await route.fulfill({ response });
        },
      );
    }
    await live.ready;
    phase = 'initial composer';
    const composer = await openComposer(page, surface, options);
    await expect.poll(() => live.subscribed, { timeout: 15_000 }).toBe(true);
    await inventoryReady(page);
    const url =
      surface === 'crm'
        ? `/api/crm/contacts/${contactPath.split('/').at(-1)}/message`
        : '/api/messages/send';
    const refusedText = `Synthetic refused ${label}`;
    let postCount = 0;
    const matchesPost = (request: { method(): string; url(): string }) =>
      request.method() === 'POST' && new URL(request.url()).pathname === url;
    page.on('request', (request) => {
      if (matchesPost(request)) postCount++;
    });
    const responseFor = (body: string) =>
      page
        .waitForResponse(
          (response) =>
            matchesPost(response.request()) && response.request().postDataJSON()?.text === body,
          { timeout: 20_000 },
        )
        .catch(() => null);

    const admitted = transport.hold(text);
    const finished = responseFor(text);
    phase = 'admission';
    await submit(composer, text);
    await expect
      .poll(() => transport.dispatches.some((dispatch) => dispatch.text === text), {
        timeout: 10_000,
      })
      .toBe(true);
    await admitted;
    await inventoryReady(page);

    const documentsBefore = live.navigations;
    switchStarted = performance.now();
    if (order === '404-first') releaseReads = () => undefined;
    await setWhatsApp(false);
    toggleResponseAt = performance.now();
    phase = order + ' withdrawal';
    if (order === '404-first') {
      assert.equal(live.deliveredHintAt, undefined);
      const second = responseFor(refusedText);
      await submit(composer, refusedText);
      const refusal = await second;
      refusalResponseAt = performance.now();
      assert.equal(refusal?.status(), 404, `${label} real second request`);
      assert.deepEqual(await refusal!.json(), { code: 'plugin_disabled' });
      await expect(composer).toHaveCount(0, { timeout: 2000 });
      withdrawalVerifiedAt = performance.now();
      await expect.poll(() => live.hasHeldHint, { timeout: 5000 }).toBe(true);
      const authoritativeOff = reenableBeforeSettlement
        ? page
            .waitForResponse(
              async (response) => {
                if (!response.ok() || new URL(response.url()).pathname !== '/api/plugins/ui-list')
                  return false;
                const data = await response.json().catch(() => null);
                return data?.off?.includes('whatsapp') === true;
              },
              { timeout: 10000 },
            )
            .catch(() => null)
        : null;
      live.deliver();
      releaseReads?.();
      releaseReads = undefined;
      if (authoritativeOff) assert(await authoritativeOff, `${label} authoritative Off refresh`);
    } else {
      await expect(composer).toHaveCount(0, { timeout: 2000 });
      withdrawalVerifiedAt = performance.now();
      assert(live.deliveredHintAt !== undefined, `${label} must receive the committed hint`);
      assert(
        !live.inventoryRequests.some(
          (time) => time >= switchStarted! && time < live.deliveredHintAt!,
        ),
        `${label} read before the hint`,
      );
    }
    assert.equal(live.navigations, documentsBefore);
    await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    await expect(page.locator('[data-send-receipt]')).toHaveCount(0);
    if (reenableBeforeSettlement) {
      phase = 'reenable';
      await setWhatsApp(true);
      await expect.poll(() => live.hasHeldHint, { timeout: 5000 }).toBe(true);
      live.deliver();
      if (surface === 'native') {
        await page.getByText('QA-ON-WA-PEER-0', { exact: true }).first().click();
      } else if (surface === 'dock') {
        await page
          .getByRole('complementary', { name: options.dockName })
          .locator('[data-channel="whatsapp"]')
          .filter({ hasText: /QA-ON-WA-PEER-0\b/ })
          .click();
      }
      await expect(composer.getByRole('textbox'), `${label} empty restored composer`).toHaveValue(
        '',
        { timeout: 20_000 },
      );
      assert.equal(postCount, 2, `${label} re-enable must not repeat a send`);
    }
    transport.release(outcome);
    phase = 'settlement';
    const settled = await finished;
    const settlementResponseAt = performance.now();
    assert.equal(settled?.status(), outcomes[outcome].status, `${label} real endpoint status`);
    await expect(page.locator(`[data-send-receipt="${outcomes[outcome].receipt}"]`)).toHaveCount(1);
    await expect(page.locator('[data-send-receipt]')).toHaveCount(1);
    const receiptCount = await page.locator('[data-send-receipt]').count();
    const settledPostCount = postCount;
    assert.equal(postCount, order === '404-first' ? 2 : 1, `${label} send was retried`);
    assert.equal(transport.dispatches.filter((dispatch) => dispatch.text === text).length, 1);
    assert(!transport.dispatches.some((dispatch) => dispatch.text === refusedText));
    await screenshot(page, `send-${label}`);

    if (surface === 'crm' && order === 'hint-first' && outcome === 'accepted') {
      await page.getByRole('button', { name: 'telegram', exact: true }).click();
      const telegram = page.locator('[data-composer-channel="telegram"]');
      const text = 'Synthetic Telegram sibling send';
      const reply = responseFor(text);
      await submit(telegram, text);
      assert.equal((await reply)?.status(), 200);
      assert.equal(
        transport.dispatches.filter(
          (dispatch) => dispatch.channel === 'telegram' && dispatch.text === text,
        ).length,
        1,
      );
      report('Telegram composer and provider admission survive WhatsApp Off');
    }

    if (testScopeSwitch) {
      await page.getByRole('button', { name: 'QA Business Org', exact: true }).click();
      await page.getByRole('menuitem', { name: /QA Plugin Proof Business/ }).click();
      await expect(
        page.getByRole('button', { name: 'QA Plugin Proof Business', exact: true }),
      ).toBeVisible();
      await expect(page.locator('[data-send-receipt]')).toHaveCount(0);
    }
    report(`Send settlement ${label}`, {
      status: settled!.status(),
      receipt: outcomes[outcome].receipt,
      receiptCount,
      postCount: settledPostCount,
      providerAdmissions: transport.dispatches.filter((dispatch) => dispatch.text === text).length,
      navigations: 0,
      ...(testScopeSwitch && { scopeCleared: true }),
      inventory: await page.evaluate(() => window.pluginProofInventory),
      orderWitness: {
        switchStarted,
        toggleResponseAt,
        refusalResponseAt,
        withdrawalVerifiedAt,
        settlementResponseAt,
        deliveredHints: live.deliveredHints,
        deliveredHintAt: live.deliveredHintAt,
        inventoryRequests: live.inventoryRequests,
      },
    });
  } catch (cause) {
    report(`Send evidence failure ${label}`, {
      phase,
      assertion: cause instanceof Error ? cause.message : String(cause),
      inventory: await page.evaluate(() => window.pluginProofInventory).catch(() => []),
      orderWitness: {
        switchStarted,
        toggleResponseAt,
        refusalResponseAt,
        withdrawalVerifiedAt,
        deliveredHints: frameWitness?.deliveredHints,
        deliveredHintAt: frameWitness?.deliveredHintAt,
        inventoryRequests: frameWitness?.inventoryRequests,
      },
    });
    await screenshot(page, `send-failed-${label}`).catch(() => undefined);
    throw cause;
  } finally {
    releaseReads?.();
    transport.discardHold(text);
    await page.close();
    await setWhatsApp(true);
  }
}

export async function qualifySendMatrix(options: Options) {
  const failures: string[] = [];
  for (const surface of surfaces) {
    for (const order of orders) {
      for (const outcome of ['accepted', 'refused', 'unknown'] as const) {
        try {
          await qualifyCell(surface, order, outcome, options);
        } catch (cause) {
          const message =
            cause instanceof Error ? cause.message.split('\n')[0] : 'Unknown fixture error';
          failures.push(surface + '-' + order + '-' + outcome + ' ' + message);
        }
      }
    }
  }
  assert.deepEqual(failures, [], 'Signed-in send outcome matrix');
}
