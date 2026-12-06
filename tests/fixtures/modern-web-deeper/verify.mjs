/** Real input plus explicitly synthetic IME; never hardware IME or physical-touch proof. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium, firefox, webkit, expect } from '@playwright/test';
import { qualify, requiredEngines, requiredScenarios } from './qualification.mjs';
const dir = path.resolve(process.env.MODERN_WEB_OUT ?? '/tmp/minion-modern-web-deeper');
const out = path.resolve(
  process.env.MODERN_WEB_EVIDENCE ?? '/tmp/minion-modern-web-deeper-evidence',
);
const engines = (process.env.MODERN_WEB_ENGINES ?? requiredEngines.join(',')).split(',');
const filter = process.env.MODERN_WEB_FILTER;
const results = [],
  unavailable = [],
  errors = [];
fs.mkdirSync(out, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'fixture-source.json')));
fs.writeFileSync(path.join(out, 'fixture-source.json'), JSON.stringify(manifest, null, 2));
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://fixture').pathname;
  const file = path.resolve(dir, name === '/' ? 'index.html' : '.' + name);
  if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.setHeader(
    'content-type',
    { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2' }[
      path.extname(file)
    ] ?? 'application/octet-stream',
  );
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
let browser;
try {
  for (const engine of engines) {
    try {
      const executablePath = process.env[`MODERN_WEB_${engine.toUpperCase()}_EXECUTABLE`];
      if (!{ chromium, firefox, webkit }[engine]) throw new Error('Unknown engine ' + engine);
      browser = await { chromium, firefox, webkit }[engine].launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      });
    } catch (error) {
      unavailable.push({ engine, error: String(error) });
      continue;
    }
    for (const name of requiredScenarios.filter((n) => !filter || new RegExp(filter).test(n))) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        hasTouch: engine !== 'firefox' && /DISC-(320|390|transcript)/.test(name),
      });
      const pageErrors = [];
      await context.route('**/*', (route) =>
        route.request().url().startsWith(base) ? route.continue() : route.abort(),
      );
      await context.routeWebSocket('**/*', (route) => route.close());
      if (name === 'IME-shared-mod-control')
        await context.addInitScript(() => {
          Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' });
          Object.defineProperty(navigator, 'userAgent', {
            get: () => 'Synthetic Linux hotkey platform',
          });
        });
      if (name === 'IME-shared-mod-meta-emulated')
        await context.addInitScript(() =>
          Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }),
        );
      if (name === 'ESC-popover-fallback')
        await context.addInitScript(() => {
          HTMLElement.prototype.showPopover = () => {
            throw new Error('Fixture unsupported popover');
          };
        });
      if (name === 'ESC-modal-selector-fallback')
        await context.addInitScript(() => {
          const match = Element.prototype.matches;
          Element.prototype.matches = function (selector) {
            if (selector === ':modal')
              throw new DOMException('Fixture unsupported selector', 'SyntaxError');
            return match.call(this, selector);
          };
        });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const modifier = await page.evaluate(() =>
        /mac/i.test(navigator.platform + navigator.userAgent) ? 'Meta' : 'Control',
      );
      page.on('pageerror', (error) => {
        pageErrors.push(String(error));
        console.error(engine, name, 'PAGE ERROR', String(error));
      });
      const observations = [];
      const visit = async (mode, width = 1440, density = 'compact') => {
        await page.setViewportSize({ width, height: 1000 });
        await page.goto(`${base}?mode=${mode}&density=${density}`);
        await page.locator('#outside').waitFor();
        await page.evaluate(() => document.fonts.ready);
      };
      const reset = () =>
        page.evaluate(() => {
          window.__deeperEvents = [];
          window.__deeperRequests = [];
        });
      const effects = () =>
        page.evaluate(() => ({
          events: window.__deeperEvents,
          requests: window.__deeperRequests.filter((r) => r.method.toUpperCase() !== 'GET'),
          state: window.__deeperFixture.snapshot(),
        }));
      const ime = async (input, safari, mod) => {
        await input.focus();
        return input.evaluate(
          (el, { safari, mod }) => {
            el.dispatchEvent(
              new CompositionEvent('compositionstart', { bubbles: true, data: '日' }),
            );
            if (safari)
              el.dispatchEvent(
                new CompositionEvent('compositionend', { bubbles: true, data: '日本' }),
              );
            const event = new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              isComposing: !safari,
              keyCode: safari ? 229 : 13,
              bubbles: true,
              cancelable: true,
              ctrlKey: mod === 'Control',
              metaKey: mod === 'Meta',
            });
            el.dispatchEvent(event);
            if (!safari)
              el.dispatchEvent(
                new CompositionEvent('compositionend', { bubbles: true, data: '日本' }),
              );
            return { defaultPrevented: event.defaultPrevented };
          },
          { safari, mod },
        );
      };
      const noSemantic = async (input, safari, mod) => {
        const before = await input.inputValue();
        await reset();
        const event = await ime(input, safari, mod);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const after = await effects();
        observations.push({ safari, event, ...after });
        assert.deepEqual(
          after.events.filter((e) => e.kind !== 'bubble'),
          [],
          'composition invoked semantic callback',
        );
        assert.deepEqual(after.requests, [], 'composition attempted transport');
        await expect(input).toHaveValue(before);
        assert.equal(event.defaultPrevented, false, 'composition consumed default');
        return after;
      };
      const panel = () => page.locator('[data-assistant-panel]');
      const openAssistant = async () => {
        await page.locator('.fa-launcher').click();
        await panel().waitFor();
      };
      const activatePointer = async (target, floor) => {
        if (
          floor &&
          engine !== 'firefox' &&
          (await page.evaluate(() => matchMedia('(pointer:coarse)').matches))
        )
          await target.tap();
        else await target.click();
      };
      const modal = () =>
        page.locator('dialog[open]').filter({ has: page.locator('#dialog-field') });
      const focusedModal = async () => {
        await page.locator('#open-modal').click();
        await page.locator('#dialog-field').focus();
        await expect(modal()).toBeVisible();
      };
      const finishModal = async () => {
        await modal().waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.body.style.overflow), '');
      };
      const dimensions = async (scope, floor) => {
        for (const selector of ['.ai-sources-head', '.ai-tool-head', '.ai-steps-head']) {
          const target = scope.locator(selector).first();
          await target.waitFor();
          const protocolBox = await target.boundingBox();
          assert.ok(protocolBox);
          const box = await target.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              minHeight: getComputedStyle(el).minHeight,
            };
          });
          observations.push({
            selector,
            box,
            protocolBox,
            input:
              engine === 'firefox'
                ? 'native pointer, narrow floor'
                : 'native pointer or emulated touch',
          });
          if (floor) {
            assert.equal(box.minHeight, '44px', 'shared touch floor did not win');
            assert.ok(box.height >= 44, `${selector} ${box.height}px below44`);
          } else assert.equal(box.height, selector === '.ai-steps-head' ? 26 : 24);
          const initial = await target.getAttribute('aria-expanded');
          assert.equal(
            initial,
            name === 'DISC-transcript' && selector === '.ai-steps-head' ? 'true' : 'false',
          );
          await activatePointer(target, floor);
          await expect(target).toHaveAttribute(
            'aria-expanded',
            initial === 'true' ? 'false' : 'true',
          );
          await target.focus();
          observations.push({
            phase: 'before-Space',
            selector,
            focus: await target.evaluate((el) => ({
              owns: el === document.activeElement,
              active: document.activeElement?.outerHTML.slice(0, 200),
            })),
          });
          await target.press('Space');
          await expect(target).toBeFocused();
          observations.push({
            phase: 'after-Space',
            selector,
            focus: await target.evaluate((el) => ({
              owns: el === document.activeElement,
              expanded: el.getAttribute('aria-expanded'),
              active: document.activeElement?.outerHTML.slice(0, 200),
            })),
          });
          await expect(target).toHaveAttribute('aria-expanded', initial);
          await target.press('Enter');
          await expect(target).toBeFocused();
          await expect(target).toHaveAttribute(
            'aria-expanded',
            initial === 'true' ? 'false' : 'true',
          );
        }
      };
      try {
        if (name.startsWith('IME-shared')) {
          const mod = name.includes('meta') ? 'Meta' : name.includes('mod') ? 'Control' : undefined;
          for (const safari of [false, true]) {
            await visit(mod ? 'mod' : 'helper');
            const input = page.locator('#helper');
            await input.fill('Synthetic 日本');
            const after = await noSemantic(input, safari, mod);
            assert.equal(after.events.filter((e) => e.kind === 'bubble').length, 1);
            await reset();
            await page.keyboard.press(mod ? `${mod}+Enter` : 'Enter');
            const normal = await effects();
            assert.equal(normal.events.filter((e) => e.kind === 'helper').length, 1);
            assert.equal(
              normal.events.some((e) => e.kind === 'bubble'),
              false,
            );
            assert.deepEqual(normal.events[0], { kind: 'helper', prevented: true, context: true });
          }
          await visit(mod ? 'mod' : 'helper');
          const input = page.locator('#helper');
          await input.fill('Synthetic');
          await reset();
          if (mod) {
            await page.keyboard.press('Enter');
            await expect(input).toHaveValue('Synthetic\n');
          } else
            for (const key of ['Shift+Enter', 'Control+Enter', 'Meta+Enter', 'Alt+Enter'])
              await page.keyboard.press(key);
          assert.equal((await effects()).events.filter((e) => e.kind === 'helper').length, 0);
        } else if (name === 'IME-native-form') {
          await visit('native');
          await page.locator('#native').fill('Native');
          await reset();
          await page.keyboard.press('Enter');
          assert.equal((await effects()).events.filter((e) => e.kind === 'native').length, 1);
        } else if (name.startsWith('IME-chat')) {
          const menu = name.endsWith('menu'),
            capture = name.endsWith('capture');
          for (const safari of [false, true]) {
            await visit('chat');
            const input = page.locator('textarea');
            await input.fill(menu ? '@Syn' : 'Synthetic 日本');
            if (menu) await page.locator('[role=listbox]').waitFor();
            await noSemantic(input, safari, capture ? modifier : undefined);
            if (menu) {
              await expect(page.locator('[role=listbox]')).toBeVisible();
              assert.equal(await page.locator('.ref-pill').count(), 0);
            }
            await reset();
            await page.keyboard.press(capture ? `${modifier}+Enter` : 'Enter');
            if (menu) {
              await page.locator('[role=listbox]').waitFor({ state: 'detached' });
              await expect(input).toHaveValue('');
              assert.equal((await effects()).events.length, 0);
              assert.equal(await page.locator('.ref-pill').count(), 1);
            } else {
              await expect
                .poll(
                  async () =>
                    (await effects()).events.filter((e) => e.kind === (capture ? 'capture' : 'ask'))
                      .length,
                )
                .toBe(1);
            }
          }
          if (!menu && !capture) {
            for (const [key, kind] of [
              ['Alt+Enter', 'ask'],
              [`${modifier}+Enter`, 'capture'],
            ]) {
              await visit('chat');
              await page.locator('textarea').fill('Synthetic');
              await reset();
              await page.keyboard.press(key);
              assert.equal((await effects()).events.filter((e) => e.kind === kind).length, 1);
            }
            await visit('chat');
            const input = page.locator('textarea');
            await input.fill('Synthetic');
            await reset();
            await page.keyboard.press('Shift+Enter');
            await expect(input).toHaveValue('Synthetic\n');
            assert.equal((await effects()).events.length, 0);
          }
        } else if (name.startsWith('IME-prompt')) {
          const mode = name.endsWith('streaming')
            ? 'prompt-streaming'
            : name.endsWith('parent')
              ? 'prompt-parent'
              : 'prompt';
          for (const safari of [false, true]) {
            await visit(mode);
            const input = page.locator('textarea');
            await input.fill('Synthetic 日本');
            await noSemantic(input, safari);
            await reset();
            await page.keyboard.press('Enter');
            assert.deepEqual(
              (await effects()).events.map((e) => e.kind),
              [
                mode === 'prompt-streaming'
                  ? 'stop'
                  : mode === 'prompt-parent'
                    ? 'parent'
                    : 'prompt',
              ],
            );
          }
          if (mode === 'prompt') {
            for (const key of ['Control+Enter', 'Meta+Enter', 'Alt+Enter']) {
              await visit(mode);
              await page.locator('textarea').fill('Synthetic modifier');
              await reset();
              await page.keyboard.press(key);
              assert.deepEqual(
                (await effects()).events.map((e) => e.kind),
                ['prompt'],
              );
            }
            await visit(mode);
            const input = page.locator('textarea');
            await input.fill('Synthetic newline');
            await reset();
            await page.keyboard.press('Shift+Enter');
            await expect(input).toHaveValue('Synthetic newline\n');
            assert.equal((await effects()).events.length, 0);
          }
        } else if (name === 'IME-contact' || name.startsWith('IME-caller-')) {
          const modes = {
            'IME-contact': 'contact',
            'IME-caller-dry-run': 'dry-run',
            'IME-caller-hygiene': 'hygiene',
            'IME-caller-pinboard-add': 'pinboard-add',
            'IME-caller-pinboard-comment': 'pinboard-comment',
            'IME-caller-task-prompt': 'task',
            'IME-caller-pipeline': 'pipeline',
          };
          const mode = modes[name],
            mod = ['task', 'pipeline'].includes(mode) ? modifier : undefined;
          for (const safari of [false, true]) {
            await visit(mode);
            if (mode === 'hygiene') {
              const label = await page.evaluate(() => window.__deeperFixture.labels.blanks);
              await page.getByRole('button', { name: label, exact: false }).click();
            }
            if (mode === 'pinboard-comment')
              await page
                .getByRole('button', {
                  name: await page.evaluate(() => window.__deeperFixture.labels.commentButton),
                  exact: true,
                })
                .click();
            const input =
              mode === 'dry-run'
                ? page.locator('#dry-run-prompt')
                : mode === 'hygiene'
                  ? page.locator('.brow input')
                  : mode.startsWith('pinboard')
                    ? page.getByPlaceholder(
                        await page.evaluate(
                          (m) =>
                            m === 'pinboard-add'
                              ? window.__deeperFixture.labels.pinAdd
                              : window.__deeperFixture.labels.comment,
                          mode,
                        ),
                      )
                    : page.locator('textarea');
            await input.fill('Synthetic 日本');
            const initial = (await effects()).state;
            const after = await noSemantic(input, safari, mod);
            assert.deepEqual(after.state, initial, 'composition changed real caller state');
            if (mode === 'contact')
              assert.equal(await page.locator('.pending-thread > li').count(), 0);
            await reset();
            await page.keyboard.press(mod ? `${mod}+Enter` : 'Enter');
            if (mode === 'dry-run') {
              await expect
                .poll(
                  async () =>
                    (await effects()).requests.filter((r) =>
                      r.url.endsWith('/api/builder/ai/analyze-run'),
                    ).length,
                )
                .toBe(1);
              assert.equal(
                (await effects()).requests.filter((r) => r.url.endsWith('/api/builder/ai/dry-run'))
                  .length,
                1,
              );
            } else if (mode === 'hygiene') {
              await expect(page.locator('.brow.done')).toBeVisible();
              assert.equal(
                (await effects()).requests.filter((r) =>
                  r.url.endsWith('/api/crm/cleanup/standardize'),
                ).length,
                1,
              );
            } else if (mode.startsWith('pinboard')) {
              await page.evaluate(() => window.__deeperFixture.flush());
              const state = (await effects()).state;
              assert.equal(
                mode === 'pinboard-add' ? state.pins.length : state.pins[0].comments.length,
                1,
              );
              assert.ok(state.saved);
              await expect(input).toHaveValue('');
              assert.equal((await effects()).requests.length, 0);
            } else if (mode === 'contact') {
              await expect.poll(async () => (await effects()).requests.length).toBe(1);
              assert.match((await effects()).requests[0].url, /\/message$/);
              assert.equal(await page.locator('.pending-thread > li').count(), 1);
            } else assert.equal((await effects()).events.filter((e) => e.kind === mode).length, 1);
          }
        } else if (name.startsWith('DISC-')) {
          if (name === 'DISC-no-detail') {
            await visit('no-detail', 320);
            await expect(page.locator('#tool button')).toBeDisabled();
            assert.equal(await page.locator('#tool button').getAttribute('aria-expanded'), null);
          } else if (name === 'DISC-transcript') {
            // TODO(handoff): qualify deliberate mixed mouse/touch to Space; meta proposals/2026-12-06-transcript-hybrid-pointer-space.md.
            await visit('transcript', 390);
            await activatePointer(page.locator('#conversation .ai-steps-head'), true);
            await dimensions(page.locator('#conversation'), true);
            await activatePointer(page.locator('.fa-launcher'), true);
            await panel().waitFor();
            await activatePointer(panel().locator('.ai-steps-head'), true);
            await dimensions(panel(), true);
          } else if (name === 'DISC-density-host') {
            for (const density of ['compact', 'comfortable'])
              for (const width of [1440, 390]) {
                await visit('disclosures', width, density);
                await dimensions(page.locator('main'), width < 768);
              }
          } else {
            const width = name === 'DISC-320' ? 320 : name === 'DISC-390' ? 390 : 1440;
            await visit('disclosures', width);
            await dimensions(page.locator('main'), width < 768);
            assert.ok(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            );
          }
        } else {
          const mode =
            name === 'ESC-sheet'
              ? 'escape-sheet'
              : name === 'ESC-dirty-guard'
                ? 'escape-dirty'
                : 'escape';
          await visit(mode);
          if (name === 'ESC-ordinary-modal-first') {
            await focusedModal();
            await page.keyboard.press(`${modifier}+j`);
            await panel().waitFor();
            await page.locator('#dialog-field').focus();
          } else {
            if (name === 'ESC-popover-fallback')
              await page.locator('.fa-root').evaluate((el) => el.removeAttribute('popover'));
            if (name === 'ESC-focus-redirect') {
              await page.locator('#outside').focus();
              await page.keyboard.press(`${modifier}+j`);
              await panel().waitFor();
            } else await openAssistant();
            if (!['ESC-page-focus', 'ESC-panel-focus'].includes(name)) await focusedModal();
          }
          observations.push(
            await page.evaluate(() => ({
              modalCount: document.querySelectorAll('dialog[open]').length,
              focus: document.activeElement.id,
              overflow: document.body.style.overflow,
              rootParent: document.querySelector('.fa-root')?.parentElement?.tagName,
            })),
          );
          if (name.startsWith('ESC-authority')) {
            if (name.endsWith('immediate')) {
              const result = await page.evaluate(() => {
                const d = document.createElement('dialog');
                d.className = 'authority-change-dialog';
                const input = document.createElement('input');
                d.append(input);
                document.body.append(d);
                d.showModal();
                input.focus();
                const event = new KeyboardEvent('keydown', {
                  key: 'Escape',
                  code: 'Escape',
                  bubbles: true,
                  cancelable: true,
                });
                input.dispatchEvent(event);
                return {
                  prevented: event.defaultPrevented,
                  hidden: document.querySelector('.fa-root').hidden,
                  inert: document.querySelector('.fa-root').inert,
                };
              });
              assert.deepEqual(result, { prevented: false, hidden: true, inert: true });
              observations.push(result);
            } else {
              await page.evaluate(() => window.__deeperFixture.authority(true));
              await expect(page.locator('.fa-root')).toHaveAttribute(
                'data-assistant-suspended',
                '',
              );
              await page.keyboard.press('Escape');
              await expect(page.locator('.authority-change-dialog')).not.toHaveAttribute(
                'open',
                '',
              );
              await panel().waitFor();
            }
          } else if (name === 'ESC-nested') {
            await page.locator('#open-nested').click();
            await page.locator('#nested-field').focus();
            await page.keyboard.press('Escape');
            await page.locator('#nested-field').waitFor({ state: 'detached' });
            await expect(modal()).toBeVisible();
            await expect(panel()).toBeVisible();
          } else if (name === 'ESC-dirty-guard') {
            await page.locator('#dialog-field').fill('Synthetic dirty');
            await page.keyboard.press('Escape');
            await page.locator('.discard-keep').click();
            await expect(modal()).toBeVisible();
            await expect(panel()).toBeVisible();
          } else if (name === 'ESC-mod-j') {
            await page.keyboard.press(`${modifier}+j`);
            await panel().waitFor({ state: 'detached' });
            await expect(modal()).toBeVisible();
            await page.keyboard.press(`${modifier}+j`);
            await panel().waitFor();
          } else if (['ESC-panel-focus', 'ESC-assistant-first-close'].includes(name)) {
            await panel().getByRole('button').first().focus();
            await page.keyboard.press('Escape');
            await panel().waitFor({ state: 'detached' });
            if (name === 'ESC-assistant-first-close') {
              await page.locator('#dialog-field').focus();
              await page.keyboard.press('Escape');
              await finishModal();
            }
          } else if (name === 'ESC-page-focus') {
            await page.locator('#outside').focus();
            await page.keyboard.press('Escape');
            await panel().waitFor({ state: 'detached' });
            await expect(page.locator('#outside')).toBeFocused();
          } else {
            await page.keyboard.press('Escape');
            await finishModal();
            await expect(panel()).toBeVisible();
            if (name === 'ESC-focus-redirect') {
              await panel().getByRole('button').first().focus();
              await page.locator('#outside').evaluate((el) =>
                el.addEventListener('focus', () => document.querySelector('#redirect').focus(), {
                  once: true,
                }),
              );
              await page.keyboard.press('Escape');
              await panel().waitFor({ state: 'detached' });
              await expect(page.locator('#redirect')).toBeFocused();
            }
            if (name === 'ESC-modal-first-close') {
              await page.locator('#outside').focus();
              await page.keyboard.press('Escape');
              await panel().waitFor({ state: 'detached' });
            }
          }
        }
        assert.deepEqual(pageErrors, [], 'fixture runtime errors');
        await page.screenshot({ path: path.join(out, `${engine}-${name}.png`) });
        results.push({ engine, name, pass: true, browser: browser.version(), observations });
      } catch (error) {
        results.push({
          engine,
          name,
          pass: false,
          browser: browser.version(),
          error: String(error),
          observations,
          pageErrors,
        });
        await page
          .screenshot({ path: path.join(out, `${engine}-${name}-failed.png`) })
          .catch(() => {});
      } finally {
        fs.writeFileSync(
          path.join(out, 'progress.json'),
          JSON.stringify({ results, unavailable, errors }, null, 2),
        );
        await context.close();
      }
      console.log(
        `${engine} ${name}: ${results.at(-1).pass ? 'PASS' : 'FAIL ' + results.at(-1).error}`,
      );
    }
    await browser.close();
    browser = null;
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
const qualification = qualify({
  engines,
  filtered: filter !== undefined,
  results,
  unavailable,
  errors,
});
fs.writeFileSync(
  path.join(out, 'results.json'),
  JSON.stringify(
    {
      qualification,
      engines,
      syntheticIME: true,
      physicalTouch: false,
      manifest,
      unavailable,
      errors,
      results,
    },
    null,
    2,
  ) + '\n',
);
console.log(JSON.stringify(qualification));
process.exitCode = qualification.qualified ? 0 : 1;
