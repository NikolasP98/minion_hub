/** Actual-component regressions. Synthetic composition is explicitly not OS IME proof. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chromium, firefox, webkit, expect } from '@playwright/test';
import { qualify, requiredEngines } from './qualification.mjs';

const dir = process.env.MODERN_WEB_OUT ?? '/tmp/minion-modern-web-five';
const out = process.env.MODERN_WEB_EVIDENCE ?? '/tmp/minion-modern-web-five-evidence';
const engines = (process.env.MODERN_WEB_ENGINES ?? requiredEngines.join(','))
  .split(',')
  .map((engine) => engine.trim());
const filtered = process.env.MODERN_WEB_FILTER !== undefined;
fs.mkdirSync(out, { recursive: true });
const server = http.createServer((req, res) => {
  const file = path.join(dir, req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0]);
  if (!file.startsWith(dir + '/') || !fs.existsSync(file)) return res.writeHead(404).end();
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
const results = [];
const unavailable = [];
const errors = [];
const axeSource = fs.readFileSync(
  createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
  'utf8',
);
const buildSource = fs.existsSync(path.join(dir, 'fixture-source.json'))
  ? JSON.parse(fs.readFileSync(path.join(dir, 'fixture-source.json'), 'utf8'))
  : null;
const sourceHead =
  buildSource?.gitHead ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const sourceDiff =
  buildSource?.sourceDiff ?? execFileSync('git', ['diff', '--', 'src'], { encoding: 'utf8' });
if (buildSource)
  fs.writeFileSync(path.join(out, 'fixture-source.json'), JSON.stringify(buildSource, null, 2));
fs.writeFileSync(path.join(out, 'source.patch'), sourceDiff);

for (const engine of engines) {
  let browser;
  try {
    const executablePath = process.env[`MODERN_WEB_${engine.toUpperCase()}_EXECUTABLE`];
    browser = await { chromium, firefox, webkit }[engine].launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
  } catch (e) {
    unavailable.push({ engine, error: String(e) });
    continue;
  }
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: engine !== 'firefox',
  });
  // Any escaped network call must fail rather than reach production or a gateway.
  await context.route('**/*', (route) =>
    route.request().url().startsWith(base) ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const modifier = await page.evaluate(() =>
    /mac/i.test(navigator.platform + navigator.userAgent) ? 'Meta' : 'Control',
  );
  page.on('pageerror', (error) => errors.push({ engine, error: String(error) }));
  const visit = async (mode, width = 390, height = 844) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(`${base}?mode=${mode}`);
    await page.locator('#outside').waitFor();
    await page.evaluate(() => document.fonts.ready);
  };
  const checkLauncherDescription = async () => {
    const launcher = page.locator('.fa-launcher');
    await expect(launcher).toHaveAccessibleName('Open assistant');
    const bubble = page.locator('#fa-pill-bubble');
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('#fa-pill-bubble')).opacity === '1',
    );
    await expect(launcher).toHaveAccessibleDescription(
      (await bubble.innerText()).replace(/\s+/g, ' ').trim(),
    );
    await page.addScriptTag({ content: axeSource });
    const violations = await page.evaluate(
      async () =>
        (await window.axe.run('.fa-launcher', { runOnly: ['label-content-name-mismatch'] }))
          .violations,
    );
    assert.deepEqual(
      violations,
      [],
      'focused launcher description became conflicting button label text',
    );
  };
  const settledLauncherBox = async (launcher) => {
    await launcher.evaluate(async (el) => {
      await Promise.all(
        [...el.getAnimations(), ...el.parentElement.getAnimations()].map((animation) =>
          animation.finished.catch(() => {}),
        ),
      );
    });
    return launcher.boundingBox();
  };
  const checkCallPillFocus = async (connected) => {
    const transcript = page.locator('button[title="Open call transcript"]');
    const panel = page.locator('[data-assistant-panel]');
    const start = async () => {
      await visit('assistant');
      await page.evaluate((value) => {
        window.__fixture.connected(value);
        window.__fixture.call(true);
      }, connected);
      await transcript.waitFor();
    };
    const open = async () => {
      await transcript.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      assert.ok(
        await page.evaluate(() =>
          document.activeElement.matches('button:enabled, textarea:enabled, input:enabled'),
        ),
        'call transcript opening did not focus a useful enabled control',
      );
    };
    for (const close of ['Escape', 'minimize', 'shortcut']) {
      await start();
      if (close === 'shortcut') {
        assert.ok(await page.evaluate(() => document.activeElement === document.body));
        await page.keyboard.press(`${modifier}+j`);
        await page.waitForFunction(() =>
          document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
        );
      } else await open();
      await page.screenshot({
        path: path.join(out, `${engine}-call-${connected}-${close}-open.png`),
      });
      if (close === 'minimize') await page.locator('[role=toolbar] button').last().click();
      else await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      await transcript.waitFor();
      const observed = await transcript.evaluate((el) => ({
        restored: el === document.activeElement,
        activeTag: document.activeElement.tagName,
        activeLabel: document.activeElement.getAttribute('aria-label'),
      }));
      fs.writeFileSync(
        path.join(out, `${engine}-call-${connected}-${close}.json`),
        JSON.stringify({ connected, close, ...observed }, null, 2),
      );
      await page.screenshot({
        path: path.join(out, `${engine}-call-${connected}-${close}-closed.png`),
      });
      assert.ok(
        observed.restored,
        `call transcript ${close} stranded focus: ${JSON.stringify(observed)}`,
      );
    }
    for (const state of ['connected', 'disabled', 'hidden', 'removed', 'redirected']) {
      await start();
      await page.locator('#outside').focus();
      await page.keyboard.press(`${modifier}+j`);
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      await page.locator('#outside').evaluate((el, state) => {
        if (state === 'disabled') el.disabled = true;
        if (state === 'hidden') el.hidden = true;
        if (state === 'removed') el.remove();
        if (state === 'redirected')
          el.addEventListener('focus', () => document.querySelector('#authority').focus(), {
            once: true,
          });
      }, state);
      await page.keyboard.press('Escape');
      await transcript.waitFor();
      await expect(
        state === 'connected'
          ? page.locator('#outside')
          : state === 'redirected'
            ? page.locator('#authority')
            : transcript,
      ).toBeFocused();
    }
    for (const outside of ['#outside', 'h1']) {
      await start();
      await open();
      await page.locator(outside).click();
      await page.keyboard.press('Escape');
      await transcript.waitFor();
      if (outside === 'h1')
        assert.ok(await page.evaluate(() => document.activeElement === document.body));
      else await expect(page.locator(outside)).toBeFocused();
    }
    await start();
    await open();
    await page.evaluate(() => window.__fixture.call(false));
    await page.keyboard.press('Escape');
    await expect(page.locator('.fa-launcher')).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() =>
      document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
    );
    await page.evaluate(() => window.__fixture.call(true));
    await page.keyboard.press('Escape');
    await expect(transcript).toBeFocused();
    if (connected) {
      await open();
      await page.evaluate(() => window.__fixture.connected(false));
      await page.locator('textarea:disabled').waitFor();
      await page.keyboard.press('Escape');
      await expect(transcript).toBeFocused();
    }
    assert.deepEqual(
      await page.evaluate(() =>
        (window.__auditRequests ?? []).filter((request) => request.method !== 'GET'),
      ),
      [],
      'focus-only synthetic call scenarios issued a mutation request',
    );
  };
  const check = async (name, fn) => {
    if (process.env.MODERN_WEB_FILTER && !new RegExp(process.env.MODERN_WEB_FILTER).test(name))
      return;
    try {
      await fn();
      results.push({ engine, version: browser.version(), name, pass: true });
    } catch (error) {
      results.push({ engine, version: browser.version(), name, pass: false, error: String(error) });
      await page
        .screenshot({
          path: path.join(out, `${engine}-${name.replaceAll(/[^a-z0-9-]/gi, '-')}-failure.png`),
        })
        .catch(() => {});
    }
    fs.writeFileSync(
      path.join(out, 'results.json'),
      JSON.stringify(
        {
          sourceHead,
          dirtySource: !!sourceDiff,
          qualification: { qualified: false, status: 'running' },
          results,
          unavailable,
          errors,
        },
        null,
        2,
      ),
    );
    console.log(`${engine} ${name}: ${results.at(-1).pass ? 'PASS' : results.at(-1).error}`);
  };

  for (const [width, height] of [
    [320, 844],
    [390, 844],
    [844, 390],
    [1440, 1000],
  ]) {
    await check(`MW-01-${width}x${height}`, async () => {
      await visit('calendar', width, height);
      const buttons = page.locator('.ws-day');
      await assert.equal(await buttons.count(), 7);
      const bounds = await buttons.evaluateAll((nodes) =>
        nodes.map((n) => {
          const r = n.getBoundingClientRect();
          return { x: r.x, right: r.right, y: r.y, width: r.width, height: r.height };
        }),
      );
      assert.ok(bounds[0].width >= 44 && bounds[0].height >= 44, JSON.stringify(bounds));
      // Former Monday/Tuesday overlap region; this point must still belong to Monday.
      if (width === 320 || width === 390) {
        const a = bounds[0];
        const x = width === 320 ? 87 : a.right - 2;
        if (engine === 'chromium' || engine === 'webkit')
          await page.touchscreen.tap(x, a.y + a.height / 2);
        else await page.mouse.click(x, a.y + a.height / 2);
        assert.equal(await page.evaluate(() => window.__auditEvents.at(-1)), '2026-09-07');
      }
      for (let i = 1; i < bounds.length; i++)
        assert.ok(
          bounds[i].x >= bounds[i - 1].right,
          'day target overlap: ' + JSON.stringify(bounds),
        );
      for (let i = 0; i < 7; i++) {
        await buttons.nth(i).focus();
        await page.keyboard.press('Enter');
        assert.equal(
          await page.evaluate(() => window.__auditEvents.at(-1)),
          `2026-09-${String(7 + i).padStart(2, '0')}`,
        );
        // Focus scrolls the day into view. Click actual visible left/right edges.
        const r = await buttons.nth(i).boundingBox();
        const region = await page.locator('.days').boundingBox();
        for (const x of [
          Math.max(r.x, region.x) + 2,
          Math.min(r.x + r.width, region.x + region.width) - 2,
        ]) {
          await page.mouse.click(x, r.y + r.height / 2);
          assert.equal(
            await page.evaluate(() => window.__auditEvents.at(-1)),
            `2026-09-${String(7 + i).padStart(2, '0')}`,
          );
        }
      }
      for (const [i, dir] of [
        [0, -1],
        [1, 1],
      ]) {
        const arrow = page.locator('.strip > button').nth(i);
        await arrow.focus();
        await page.keyboard.press('Enter');
        assert.equal(await page.evaluate(() => window.__auditEvents.at(-1)), dir);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(out, `${engine}-calendar-${width}.png`) });
    });
  }

  await check('MW-02-composition', async () => {
    await visit('overlays', 1440, 1000);
    await page.locator('#open-palette').click();
    const input = page.locator('[data-palette-input]');
    await input.focus();
    await page.keyboard.press('ArrowDown');
    const active = await input.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowUp');
    assert.notEqual(await input.getAttribute('aria-activedescendant'), active);
    for (const safari of [false, true]) {
      await input.evaluate((el, safari) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'に' }));
        if (safari)
          el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日' }));
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: safari ? 229 : 13,
            isComposing: !safari,
            bubbles: true,
            cancelable: true,
          }),
        );
        if (!safari)
          el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日' }));
      }, safari);
      assert.equal(
        await page.locator('dialog:modal').count(),
        1,
        'composition confirmation closed palette',
      );
      assert.equal(
        await page.evaluate(() => (window.__fixtureNav ?? []).length),
        0,
        'composition navigated',
      );
    }
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('dialog:modal'));
    assert.equal(await page.evaluate(() => window.__fixtureNav.length), 1);
    await page.locator('#open-palette').click();
    await input.focus();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog:modal'));
  });

  for (const mode of ['overlays', 'sheet']) {
    for (const motion of [
      'normal',
      'static-reduce',
      'live-immediate',
      'live-delay',
      'zero',
      'cancel',
      'closing-reduce',
    ]) {
      await check(`MW-04-${mode}-${motion}`, async () => {
        await visit(mode);
        if (motion === 'static-reduce') await page.emulateMedia({ reducedMotion: 'reduce' });
        if (motion === 'zero')
          await page.addStyleTag({
            content: '.dialog-content { animation-duration: 0s !important; }',
          });
        const opener = page.locator(mode === 'sheet' ? '#open-sheet' : '#open-modal');
        await opener.click();
        await page.waitForTimeout(350);
        assert.equal(await page.locator('dialog:modal').count(), 1);
        if (motion.startsWith('live')) {
          // Same native media emulation as audit, immediately followed by a real Escape.
          if (engine === 'chromium') {
            const cdp = await context.newCDPSession(page);
            await cdp.send('Emulation.setEmulatedMedia', {
              features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
            });
            // Keep the exact media-change → Escape boundary free of detach work.
          } else await page.emulateMedia({ reducedMotion: 'reduce' });
          if (motion === 'live-delay') await page.waitForTimeout(500);
        }
        await page.keyboard.press('Escape');
        if (motion === 'closing-reduce') await page.emulateMedia({ reducedMotion: 'reduce' });
        if (motion === 'cancel')
          await page.evaluate(() =>
            document
              .querySelector('dialog:modal [data-part=content]')
              ?.getAnimations()
              .forEach((a) => a.cancel()),
          );
        await page.waitForFunction(() => !document.querySelector('dialog:modal'), null, {
          timeout: 2500,
        });
        assert.equal(await page.evaluate(() => document.body.style.overflow), '');
        assert.ok(
          await opener.evaluate((el) => el === document.activeElement),
          'focus not returned',
        );
      });
    }
    await check(`MW-04-${mode}-reopen-lock`, async () => {
      await visit(mode);
      const selector = mode === 'sheet' ? '#open-sheet' : '#open-modal';
      await page.evaluate(() => window.__fixture.lock());
      await page.locator(selector).click();
      await page.waitForTimeout(350);
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.__fixture.setOpen(true));
      await page.waitForTimeout(400);
      assert.equal(await page.locator('dialog:modal').count(), 1, 'old close finished new opening');
      assert.ok(
        await page.locator('dialog:modal').evaluate((el) => el.contains(document.activeElement)),
        'old closing stranded reopened focus',
      );
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog:modal'));
      assert.equal(
        await page.evaluate(() => document.body.style.overflow),
        'hidden',
        'released other lock',
      );
      await page.evaluate(() => window.__fixture.unlock());
      assert.equal(await page.evaluate(() => document.body.style.overflow), '');
    });
  }
  await check('MW-04-nested-Escape', async () => {
    await visit('overlays');
    await page.locator('#open-modal').click();
    await page.locator('dialog:modal button[aria-haspopup=menu]').click();
    await page.locator('dialog:modal [role=menu]:visible').waitFor();
    await page.locator('dialog:modal [role=menu]:visible').focus();
    await page.keyboard.press('ArrowDown');
    // Zag installs its dismissable-layer listener after deferred frame setup.
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('dialog:modal').count(), 1);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog:modal'));
  });

  await check('MW-03-keyboard-focus', async () => {
    await visit('assistant');
    const launcher = page.locator('.fa-launcher');
    assert.ok(await page.evaluate(() => document.activeElement === document.body));
    await page.keyboard.press(`${modifier}+j`);
    await page.waitForFunction(() =>
      document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
    );
    await page.keyboard.press('Escape');
    await launcher.waitFor();
    assert.ok(
      await launcher.evaluate((el) => el === document.activeElement),
      'BODY shortcut opening did not restore the offline launcher',
    );
    await page.screenshot({ path: path.join(out, `${engine}-assistant-body-offline.png`) });
    await checkLauncherDescription();
    await launcher.focus();
    await page.keyboard.press('Enter');
    await page.locator('[role=toolbar]').waitFor();
    assert.ok(
      await page
        .locator('[role=toolbar]')
        .evaluate((el) => el.parentElement.contains(document.activeElement)),
      'opening stranded focus',
    );
    await page.screenshot({ path: path.join(out, `${engine}-assistant-open.png`) });
    await page.keyboard.press('Escape');
    await launcher.waitFor();
    assert.ok(
      await launcher.evaluate((el) => el === document.activeElement),
      'closing stranded focus',
    );
    await page.locator('#outside').focus();
    await page.keyboard.press(`${modifier}+j`);
    await page.locator('[role=toolbar]').waitFor();
    assert.ok(
      await page
        .locator('[role=toolbar]')
        .evaluate((el) => el.parentElement.contains(document.activeElement)),
    );
    await page.keyboard.press('Escape');
    assert.ok(
      await page.locator('#outside').evaluate((el) => el === document.activeElement),
      'shortcut invoking control lost',
    );
    for (const connected of [false, true]) {
      await visit('assistant');
      await page.evaluate((value) => window.__fixture.connected(value), connected);
      await page.locator('#outside').focus();
      await page.keyboard.press(`${modifier}+j`);
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      // A caller can redirect focus synchronously when its invoker receives it.
      await page.locator('#outside').evaluate((el) => {
        el.addEventListener('focus', () => document.querySelector('#authority').focus(), {
          once: true,
        });
      });
      await page.keyboard.press('Escape');
      await launcher.waitFor();
      assert.ok(
        await page.locator('#authority').evaluate((el) => el === document.activeElement),
        `launcher fallback stole caller-redirected focus (connected=${connected})`,
      );
      await page.screenshot({
        path: path.join(out, `${engine}-assistant-focus-redirect-${connected}.png`),
      });
    }
    for (const state of ['disabled', 'hidden', 'removed']) {
      await visit('assistant');
      await page.locator('#outside').focus();
      await page.keyboard.press(`${modifier}+j`);
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      await page.locator('#outside').evaluate((el, state) => {
        if (state === 'disabled') el.disabled = true;
        if (state === 'hidden') el.hidden = true;
        if (state === 'removed') el.remove();
      }, state);
      await page.keyboard.press('Escape');
      await launcher.waitFor();
      assert.ok(
        await launcher.evaluate((el) => el === document.activeElement),
        `${state} invoker did not fall back to the launcher`,
      );
    }
    await checkCallPillFocus(false);
  });
  await check('MW-03-nonmodal-pointer-minimize-authority', async () => {
    await visit('assistant');
    await page.locator('.fa-launcher').click();
    await page.locator('[role=toolbar]').waitFor();
    assert.equal(await page.locator('dialog:modal').count(), 0);
    // First enabled panel control → previous page control: no modal Tab trap.
    await page.locator('[role=toolbar] button').first().focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await page.locator('#authority').evaluate((el) => el === document.activeElement));
    await page.locator('#outside').focus();
    await page.keyboard.press('Escape');
    await page.locator('.fa-launcher').waitFor();
    assert.ok(
      await page.locator('#outside').evaluate((el) => el === document.activeElement),
      'stole legitimate page focus',
    );
    for (const connected of [false, true]) {
      await page.evaluate((value) => window.__fixture.connected(value), connected);
      await page.locator('#outside').focus();
      await page.keyboard.press(`${modifier}+j`);
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      await page.locator('h1').click();
      assert.ok(await page.evaluate(() => document.activeElement === document.body));
      await page.keyboard.press('Escape');
      await page.locator('.fa-launcher').waitFor();
      assert.ok(
        await page.evaluate(() => document.activeElement === document.body),
        `stole focus after an outside static-content click (connected=${connected})`,
      );
      await page.screenshot({
        path: path.join(out, `${engine}-assistant-outside-static-${connected}.png`),
      });
    }
    await page.evaluate(() => window.__fixture.connected(false));
    await page.locator('.fa-launcher').focus();
    await page.keyboard.press('Enter');
    await page.locator('[role=toolbar] button').last().click();
    await page.locator('.fa-launcher').waitFor();
    assert.ok(await page.locator('.fa-launcher').evaluate((el) => el === document.activeElement));
    await page.locator('.fa-launcher').click();
    await page.evaluate(() => window.__fixture.authority(true));
    await page.waitForTimeout(100);
    await page.keyboard.press(`${modifier}+j`);
    assert.equal(await page.locator('[role=toolbar]').count(), 1, 'authority hotkey toggled panel');
    assert.ok(
      await page.evaluate(() =>
        document
          .querySelector('dialog.authority-change-dialog:modal')
          ?.contains(document.activeElement),
      ),
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog:modal'));
    await page.locator('[role=toolbar]').waitFor({ state: 'visible' });
    await page.evaluate(() => window.__fixture.connected(true));
    await page.waitForTimeout(100);
    await page.locator('[role=toolbar] button').last().focus();
    await page.keyboard.press('Escape');
    await page.locator('.fa-launcher').waitFor();
    assert.ok(await page.locator('.fa-launcher').evaluate((el) => el === document.activeElement));
    for (const [width, height] of [
      [320, 720],
      [390, 844],
      [844, 390],
      [1280, 900],
    ]) {
      await visit('assistant', width, height);
      const launcher = page.locator('.fa-launcher');
      const before = await launcher.boundingBox();
      await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
      await page.mouse.down();
      await page.mouse.move(width * 0.3, height * 0.25, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      const after = await launcher.boundingBox();
      assert.equal(after.width, 44);
      assert.equal(after.height, 44);
      assert.ok(
        Math.hypot(after.x - before.x, after.y - before.y) > 30,
        'launcher drag did not move',
      );
      assert.equal(
        await page.locator('[data-assistant-panel]').count(),
        0,
        'drag opened the panel',
      );
      await page.locator('#authority').focus();
      await page.keyboard.press('Tab');
      assert.ok(await launcher.evaluate((el) => el === document.activeElement));
      await checkLauncherDescription();
      const bubble = await page.locator('#fa-pill-bubble').boundingBox();
      assert.ok(
        bubble.x >= 0 &&
          bubble.x + bubble.width <= width &&
          bubble.y >= 0 &&
          bubble.y + bubble.height <= height,
        'launcher description left the viewport',
      );
      await page.screenshot({ path: path.join(out, `${engine}-assistant-drag-${width}.png`) });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      await page.keyboard.press('Escape');
      await launcher.waitFor();
      assert.ok(await launcher.evaluate((el) => el === document.activeElement));
      const settled = await settledLauncherBox(launcher);
      await page.evaluate(() => window.__fixture.call(true));
      const transcript = page.locator('button[title="Open call transcript"]');
      await transcript.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() =>
        document.querySelector('[data-assistant-panel]')?.contains(document.activeElement),
      );
      await page.keyboard.press('Escape');
      await expect(transcript).toBeFocused();
      await page.evaluate(() => window.__fixture.call(false));
      await launcher.waitFor();
      const restored = await settledLauncherBox(launcher);
      fs.writeFileSync(
        path.join(out, `${engine}-assistant-call-geometry-${width}.json`),
        JSON.stringify({ width, height, settled, restored }, null, 2),
      );
      assert.ok(Math.abs(restored.width - 44) < 0.001);
      assert.ok(Math.abs(restored.height - 44) < 0.001);
      assert.ok(
        Math.abs(restored.x - settled.x) < 1 && Math.abs(restored.y - settled.y) < 1,
        'call transcript return changed the saved launcher geometry',
      );
    }
  });
  await check('MW-03-connected-composer-focus', async () => {
    await visit('assistant');
    await page.evaluate(() => window.__fixture.connected(true));
    assert.ok(await page.evaluate(() => document.activeElement === document.body));
    await page.keyboard.press(`${modifier}+j`);
    const connectedComposer = page.locator('textarea:enabled');
    await connectedComposer.waitFor();
    assert.ok(
      await connectedComposer.evaluate((el) => el === document.activeElement),
      'BODY shortcut opening did not focus the connected composer',
    );
    await page.keyboard.press('Escape');
    await page.locator('.fa-launcher').waitFor();
    assert.ok(
      await page.locator('.fa-launcher').evaluate((el) => el === document.activeElement),
      'BODY shortcut opening did not restore the connected launcher',
    );
    await page.screenshot({ path: path.join(out, `${engine}-assistant-body-connected.png`) });
    await checkLauncherDescription();
    await page.locator('.fa-launcher').focus();
    await page.keyboard.press('Enter');
    const composer = page.locator('textarea:enabled');
    await composer.waitFor();
    assert.ok(await composer.evaluate((el) => el === document.activeElement));
    await page.keyboard.press('Escape');
    await page.locator('.fa-launcher').waitFor();
    assert.ok(await page.locator('.fa-launcher').evaluate((el) => el === document.activeElement));
    await page.keyboard.press(`${modifier}+j`);
    await composer.waitFor();
    assert.ok(await composer.evaluate((el) => el === document.activeElement));
    await page.evaluate(() => window.__fixture.connected(false));
    await page.locator('textarea:disabled').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.fa-launcher').waitFor();
    assert.ok(
      await page.locator('.fa-launcher').evaluate((el) => el === document.activeElement),
      'connection loss stranded panel focus',
    );
    await checkCallPillFocus(true);
  });
  for (const width of [320, 390, 1440]) {
    await check(`MW-05-date-${width}`, async () => {
      await visit('forms', width, 844);
      const date = page.locator('input[type=date]');
      const expected = width < 768 || engine !== 'firefox' ? 44 : 28;
      const bounds = await date.boundingBox();
      assert.ok(bounds.height >= expected, `date height ${bounds.height}, expected >= ${expected}`);
      if (expected === 44) {
        const neighbors = await page
          .locator('input:not([type=hidden])')
          .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().height));
        assert.ok(
          neighbors.every((height) => height >= 44),
          JSON.stringify(neighbors),
        );
      }
      assert.ok(await date.evaluate((el) => el.labels.length > 0));
      await date.fill('2000-02-29');
      assert.equal(await date.inputValue(), '2000-02-29');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(
        await page
          .locator('input[required]')
          .first()
          .evaluate((el) => !el.checkValidity()),
      );
      await page.screenshot({ path: path.join(out, `${engine}-quick-add-${width}.png`) });
    });
  }
  await check('MW-05-fine-pointer-density', async () => {
    const fine = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      hasTouch: false,
    });
    await fine.route('**/*', (route) =>
      route.request().url().startsWith(base) ? route.continue() : route.abort(),
    );
    try {
      const desktop = await fine.newPage();
      await desktop.goto(`${base}?mode=forms`);
      const date = desktop.locator('input[type=date]');
      await date.waitFor();
      assert.equal((await date.boundingBox()).height, 28);
    } finally {
      await fine.close();
    }
  });
  await context.close();
  await browser.close();
}
server.close();
const qualification = qualify({ engines, filtered, results, unavailable, errors });
fs.writeFileSync(
  path.join(out, 'results.json'),
  JSON.stringify(
    {
      sourceHead,
      dirtySource: !!sourceDiff,
      engines,
      filter: process.env.MODERN_WEB_FILTER ?? null,
      qualification,
      results,
      unavailable,
      errors,
      nativeIme: 'Synthetic events only; native OS IME not exercised by this suite.',
    },
    null,
    2,
  ),
);
const failed = results.filter((r) => !r.pass);
console.log(
  JSON.stringify({
    qualified: qualification.qualified,
    status: qualification.status,
    expected: qualification.expected,
    missing: qualification.missing.length,
    duplicates: qualification.duplicates.length,
    unexpected: qualification.unexpected.length,
    passed: results.length - failed.length,
    failed: failed.length,
    unavailable,
    errors,
    evidence: out,
  }),
);
process.exitCode = qualification.qualified ? 0 : 1;
