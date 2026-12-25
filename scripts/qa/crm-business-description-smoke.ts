#!/usr/bin/env bun
/** Write, read back and switch organization on the CRM business description, at laptop and phone width. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, expect as browserExpect, type Page } from '@playwright/test';
import { personaEmail, QA_PASSWORD } from './seed/ids';
import { ORG_BUSINESS, ORG_PERSONAL, SIMULATION_OWNER_TWO_ORGS } from './seed/tenancy';
import { parseEnvFile } from './snapshot-env';

const base = process.env.E2E_BASE_URL;
assert(base === 'http://127.0.0.1:5199', 'Use the hosted loopback QA app');
const qa = parseEnvFile(await readFile('.env.qa.local', 'utf8'));
const expect = browserExpect.configure({ timeout: 45_000 });
const out = 'test-results/ui-audit/crm-business-description';
const settingsApi = `${base}/api/crm/settings`;
const TEXT = 'a company that sells business software';
const laptop = { viewport: { width: 1366, height: 768 } };
const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

const receipt = {
  passed: false,
  steps: [] as string[],
  requestsAfterSave: [] as string[],
};
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });

async function open(persona: string, device: typeof laptop | typeof phone) {
  const context = await browser.newContext({ ...device, serviceWorkers: 'block' });
  context.setDefaultTimeout(45_000);
  const login = await context.request.post(`${base}/api/auth/password-login`, {
    data: { identifier: personaEmail(persona), password: qa.QA_SEED_PASSWORD ?? QA_PASSWORD },
    maxRedirects: 0,
  });
  assert.equal(login.status(), 200, `${persona}: real password login`);
  return { context, page: await context.newPage() };
}
async function useOrg(page: Page, orgId: string) {
  const res = await page.request.post(`${base}/api/active-org`, { data: { orgId } });
  assert.equal(res.status(), 200, 'organization chosen');
}
const field = (page: Page) => page.locator('section.business').getByRole('textbox');
async function show(page: Page, locale: 'en' | 'es', value: string, shot: string) {
  await page.goto(`${base}/${locale}/crm/settings?tab=business`);
  await expect(field(page)).toHaveValue(value);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 0, `${shot}: the page must not scroll sideways (${overflow}px)`);
  await page.screenshot({ path: `${out}/${shot}.png`, animations: 'disabled' });
  receipt.steps.push(shot);
}

try {
  const owner = await open(SIMULATION_OWNER_TWO_ORGS, laptop);
  await useOrg(owner.page, ORG_BUSINESS);
  await show(owner.page, 'en', '', 'laptop-empty');

  const save = owner.page
    .locator('section.business')
    .getByRole('button', { name: 'Save', exact: true });
  // A fill before hydration is lost, so repeat it until the page reacts.
  await expect(async () => {
    await field(owner.page).fill('');
    await field(owner.page).fill(TEXT);
    await expect(save).toBeEnabled({ timeout: 2_000 });
  }).toPass();
  const seen: string[] = [];
  owner.page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/crm/') || url.pathname.endsWith('__data.json'))
      seen.push(`${request.method()} ${url.pathname}`);
  });
  await save.click();
  await expect(owner.page.getByText('Description saved', { exact: true }).first()).toBeVisible();
  await expect(save).toBeDisabled();
  await owner.page.waitForTimeout(3_000); // anything the save sets off starts by now
  receipt.requestsAfterSave = [...seen];
  assert.deepEqual(
    seen.filter((entry) => !entry.startsWith('GET ') || entry.endsWith('/tick')),
    ['PUT /api/crm/settings'],
    'one save, and nothing that could start an analysis',
  );
  await owner.page.screenshot({ path: `${out}/laptop-saved.png`, animations: 'disabled' });
  await show(owner.page, 'en', TEXT, 'laptop-reloaded');

  const tooLong = await owner.page.request.put(settingsApi, {
    data: { businessDescription: 'x'.repeat(201) },
  });
  assert.equal(tooLong.status(), 400, 'a longer text is refused');

  // Switch in the real picker with an unsaved draft: neither text may follow.
  await expect(async () => {
    await field(owner.page).fill('unsaved draft of the first organization');
    await expect(save).toBeEnabled({ timeout: 2_000 });
  }).toPass();
  const sidebar = owner.page.locator('aside[aria-label="Primary"]');
  await sidebar.getByRole('button', { name: /^QA Business Org/ }).click();
  await owner.page.getByRole('menuitem', { name: /QA Personal Org/ }).click();
  await expect(field(owner.page)).toHaveValue('');
  await owner.page.screenshot({ path: `${out}/laptop-other-org.png`, animations: 'disabled' });
  receipt.steps.push('laptop-other-org');
  await owner.context.close();

  const mobile = await open(SIMULATION_OWNER_TWO_ORGS, phone);
  await useOrg(mobile.page, ORG_BUSINESS);
  await show(mobile.page, 'en', TEXT, 'phone-en');
  await show(mobile.page, 'es', TEXT, 'phone-es');
  await useOrg(mobile.page, ORG_PERSONAL);
  await show(mobile.page, 'en', '', 'phone-other-org');
  await mobile.context.close();

  const admin = await open('tenancy.user.admin', laptop);
  await show(admin.page, 'en', TEXT, 'laptop-admin');
  await expect(field(admin.page)).toBeEditable();
  const allowed = await admin.page.request.put(settingsApi, {
    data: { businessDescription: TEXT },
  });
  assert.equal(allowed.status(), 200, 'an administrator can write');
  await admin.context.close();

  for (const role of ['manager', 'staff', 'viewer']) {
    const { context, page } = await open(`tenancy.user.${role}`, laptop);
    await show(page, 'en', TEXT, `laptop-${role}`);
    await expect(field(page)).not.toBeEditable();
    await expect(page.locator('section.business').getByRole('button')).toHaveCount(0);
    for (const businessDescription of [`changed by ${role}`, '']) {
      const refused = await page.request.put(settingsApi, { data: { businessDescription } });
      assert.equal(refused.status(), 403, `${role} cannot write or clear the text`);
    }
    if (role === 'manager') {
      const other = await page.request.patch(`${base}/api/crm/accounts`, {
        data: { channel: 'whatsapp', accountId: 'not-linked', paused: true },
      });
      assert.equal(other.status(), 200, 'a manager still saves the other CRM settings');
    }
    await page.reload();
    await expect(field(page)).toHaveValue(TEXT);
    await context.close();
  }

  receipt.passed = true;
} catch (error) {
  for (const context of browser.contexts())
    for (const page of context.pages())
      await page.screenshot({ path: `${out}/failure.png` }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await writeFile(`${out}/receipt.json`, JSON.stringify(receipt, null, 2) + '\n');
}
