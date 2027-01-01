import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.AGENDA_QA_ORIGIN ?? 'http://127.0.0.1:55394');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const title = process.env.AGENDA_QA_SERVICE ?? 'Sesión gratuita de 1 hora';
const owners = [
  JSON.parse(await readFile(process.env.AGENDA_QA_OWNER_FILE, 'utf8')),
  JSON.parse(await readFile(process.env.AGENDA_QA_SECOND_OWNER_FILE, 'utf8')),
];
assert.notEqual(owners[0].email, owners[1].email);
const url = (path) => new URL('/es' + path, origin).href;
const browser = await chromium.launch({ executablePath: process.env.AGENDA_QA_CHROMIUM });
const field = (page) => page.getByLabel('Aviso mín. (min)', { exact: true });
const openEditor = async (page) => {
  await page.goto(url('/scheduling/event-types'));
  const card = page.locator('[data-part=card]').filter({ hasText: title }).first();
  await card.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(field(page)).toBeVisible();
};
async function signIn(owner) {
  const context = await browser.newContext({ locale: 'es-PE', reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto(url('/login'));
  await page.locator('#login-identifier').fill(owner.email);
  await page.locator('#login-password').fill(owner.password);
  await page.getByRole('button', { name: /Iniciar sesión/ }).click();
  await page.waitForURL((target) => !target.pathname.endsWith('/login'), { timeout: 45000 });
  return page;
}

async function save(page, notice) {
  const input = field(page);
  await input.fill(String(notice));
  const result = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname.startsWith('/api/scheduling/event-types/'),
  );
  const card = page.locator('[data-part=card]').filter({ has: input });
  await card.getByRole('button', { name: 'Guardar', exact: true }).click();
  return result;
}

try {
  const first = await signIn(owners[0]);
  await openEditor(first);
  const original = Number(await field(first).inputValue());
  const firstValue = original === 1440 ? 1441 : 1440;
  const initial = await save(first, firstValue);
  if (!initial.ok()) {
    const alert = first.getByRole('alert').last();
    await expect(alert).toBeVisible();
    console.log('Visible save error:', await alert.innerText());
    await expect(field(first)).toHaveValue(String(firstValue));
  }
  assert.equal(initial.status(), 200);
  await openEditor(first);
  await expect(field(first)).toHaveValue(String(firstValue));

  const second = await signIn(owners[1]);
  await openEditor(second);
  const newerValue = firstValue + 15;
  assert.equal((await save(second, newerValue)).status(), 200);
  const staleValue = firstValue + 30;
  const stale = await save(first, staleValue);
  assert.equal(stale.status(), 409);
  await expect(first.getByRole('alert').last()).toContainText('El registro cambió');
  await expect(field(first)).toHaveValue(String(staleValue));
  await openEditor(second);
  await expect(field(second)).toHaveValue(String(newerValue));
  assert.equal((await save(second, original)).status(), 200);
  console.log(
    'Passed: save and reload, newer edit kept, and stale editor retains its Spanish error and input.',
  );
} finally {
  await browser.close();
}
