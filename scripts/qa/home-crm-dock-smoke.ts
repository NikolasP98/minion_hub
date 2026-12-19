#!/usr/bin/env bun
/** Real password login, styled Home and a direct read on the disposable QA stack. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, expect as browserExpect } from '@playwright/test';
import { personaEmail, QA_PASSWORD } from './seed/ids';
import { parseEnvFile } from './snapshot-env';

const base = process.env.E2E_BASE_URL;
assert(base === 'http://127.0.0.1:5199', 'Use the hosted loopback QA app');
const supabase = new URL(process.env.PUBLIC_SUPABASE_URL ?? '');
assert(
  ['http://127.0.0.1:54421', 'http://localhost:54421'].includes(supabase.origin),
  'Use the hosted loopback Supabase project',
);
const qa = parseEnvFile(await readFile('.env.qa.local', 'utf8'));
const expect = browserExpect.configure({ timeout: 45_000 });
const out = 'test-results/ui-audit/home-crm-dock';
const readPath = '/api/messages?view=conversations';
const cases = [
  { label: 'reception', id: 'tenancy.user.custom-role', allowed: false, status: 403 },
  { label: 'owner', id: 'tenancy.user.owner', allowed: true, status: 200 },
] as const;

const receipt = {
  passed: false,
  route: '/en/home',
  readPath,
  cases: [] as Array<{ persona: string; steps: string[]; readStatus?: number }>,
};
await mkdir(out, { recursive: true });
const saveReceipt = () => writeFile(`${out}/receipt.json`, JSON.stringify(receipt, null, 2) + '\n');
await saveReceipt();

const browser = await chromium.launch({ headless: true });
try {
  for (const testCase of cases) {
    const result: (typeof receipt.cases)[number] = { persona: testCase.label, steps: [] };
    receipt.cases.push(result);
    const context = await browser.newContext({
      locale: 'en-US',
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });
    try {
      // Pass through the real app and auth services only. No mocked responses or routes.
      await context.route('**/*', (route) => {
        const origin = new URL(route.request().url()).origin;
        return origin === base || origin === supabase.origin ? route.continue() : route.abort();
      });
      const email = personaEmail(testCase.id);
      const login = await context.request.post(`${base}/api/auth/password-login`, {
        data: { identifier: email, password: qa.QA_SEED_PASSWORD ?? QA_PASSWORD },
        maxRedirects: 0,
      });
      assert.equal(login.status(), 200, `${testCase.label}: real password login`);
      const me = await context.request.get(`${base}/api/me`, { maxRedirects: 0 });
      assert.equal(me.status(), 200, `${testCase.label}: authenticated session`);
      const identity: unknown = await me.json();
      assert(
        identity && typeof identity === 'object' && 'email' in identity && identity.email === email,
        `${testCase.label}: session must belong to the seeded persona`,
      );
      result.steps.push('Password login and seeded session verified');

      const page = await context.newPage();
      const home = await page.goto(`${base}${receipt.route}`);
      assert.equal(home?.status(), 200, `${testCase.label}: Home loaded`);
      await expect(page).toHaveURL(`${base}${receipt.route}`);
      await expect(page.getByRole('heading', { name: /^Good to see you,/ })).toBeVisible();
      const notes = page.getByRole('complementary', { name: 'Notes and todos', exact: true });
      await expect(notes).toBeVisible();
      // A real interactive action proves the negative check is after hydration.
      await notes.getByRole('button', { name: 'Open notes and todos', exact: true }).click();
      await expect(notes.getByRole('textbox', { name: 'Search notes and todos' })).toBeVisible();
      result.steps.push('Signed-in Home rendered and Notes opened by click');

      const dock = page.getByRole('complementary', {
        name: 'Recent conversations across channels',
        includeHidden: true,
      });
      const menu = page.getByRole('menu', { name: 'Panel sections' });
      const option = menu.getByRole('menuitemcheckbox', { name: 'Omnichat', exact: true });
      try {
        await notes.getByText('Notes & Todos', { exact: true }).click({ button: 'right' });
        const read = await context.request.get(`${base}${readPath}`, { maxRedirects: 0 });
        result.readStatus = read.status();
        assert.equal(result.readStatus, testCase.status, `${testCase.label}: direct message read`);
        if (testCase.allowed) {
          await expect(dock).toBeVisible();
          await expect(option).toBeVisible();
          result.steps.push('Chat dock and its menu option visible');
        } else {
          await expect(dock).toHaveCount(0);
          await expect(option).toHaveCount(0);
          result.steps.push('Chat dock and its menu option absent');
        }
      } finally {
        // No response bodies, tracing, auth state or credentials in the evidence.
        await page.screenshot({ path: `${out}/${testCase.label}.png`, animations: 'disabled' });
      }
    } finally {
      await context.close();
    }
  }
  receipt.passed = true;
} finally {
  await browser.close();
  await saveReceipt();
}
