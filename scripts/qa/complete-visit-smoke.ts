#!/usr/bin/env bun
/**
 * Complete a three-service visit in a real browser on the disposable QA stack: a service that
 * changed refuses the whole visit, then one request completes all three although the second is
 * short of a supply: what is left leaves, and the drawer names the service and what is missing
 * until a person closes it.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, expect as browserExpect } from '@playwright/test';
import postgres from 'postgres';
import { matrixUuid, personaEmail, QA_PASSWORD } from './seed/ids';
import { ORG_BUSINESS } from './seed/tenancy';
import { validateQaDatabaseUrl } from './qa-database-guard';
import { parseEnvFile } from './snapshot-env';

const base = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5199';
assert(['localhost', '127.0.0.1'].includes(new URL(base).hostname), 'Loopback synthetic QA only');
const sql = postgres(validateQaDatabaseUrl(process.env.SUPABASE_DB_URL).href, {
  max: 1,
  prepare: false,
  onnotice: () => {},
});
const qa = parseEnvFile(await readFile('.env.qa.local', 'utf8'));
const expect = browserExpect.configure({ timeout: 60_000 });
const out = 'test-results/ui-audit/complete-visit';
await mkdir(out, { recursive: true });

const id = (salt: string) => matrixUuid('smoke.complete-visit', salt);
// Two services share the vial, the third uses the syringe.
const services = [
  { title: 'Visit one', item: 'vial' },
  { title: 'Visit two', item: 'vial' },
  { title: 'Visit three', item: 'syringe' },
].map((s, seq) => ({ ...s, seq, booking: id(`booking-${seq}`) }));
const bookings = services.map((s) => s.booking);
// The last Sunday: the seeded activity has no Sunday appointments.
const day = new Date(Date.now() - 86_400_000);
day.setUTCDate(day.getUTCDate() - day.getUTCDay());
const date = day.toISOString().slice(0, 10);

/** Fails on a second run by design: the QA database is disposable. */
async function seedVisit() {
  await sql.begin(async (tx) => {
    const [place] = await tx`
      select (select id from stk_warehouses where org_id = ${ORG_BUSINESS} and is_default) as warehouse,
        (select id from sched_resources where org_id = ${ORG_BUSINESS} and name = 'QA Treatment Room') as room`;
    assert(place?.warehouse && place.room, 'Seeded warehouse and room');
    for (const item of ['vial', 'syringe']) {
      await tx`insert into stk_items(id, org_id, code, name, uom, is_stock_item)
        values (${id(item)}, ${ORG_BUSINESS}, ${`SMOKE-${item}`}, ${`Smoke ${item}`}, 'unit', true)`;
      await tx`insert into stk_bins(org_id, item_id, warehouse_id, qty, valuation_rate)
        values (${ORG_BUSINESS}, ${id(item)}, ${place.warehouse}, 5, 10)`;
    }
    for (const s of services) {
      const product = id(`product-${s.seq}`);
      const type = id(`type-${s.seq}`);
      await tx`insert into fin_products(id, org_id, code, name, unit_price, kind)
        values (${product}, ${ORG_BUSINESS}, ${`SMOKE-V${s.seq}`}, ${s.title}, 100, 'service')`;
      await tx`insert into stk_consumption(org_id, fin_product_id, item_id, qty_per_unit)
        values (${ORG_BUSINESS}, ${product}, ${id(s.item)}, 1)`;
      await tx`insert into sched_event_types(id, org_id, slug, title, length, product_id)
        values (${type}, ${ORG_BUSINESS}, ${`smoke-visit-${s.seq}`}, ${s.title}, 30, ${product})`;
      await tx`insert into sched_bookings(id, org_id, uid, event_type_id, resource_id, start_time, end_time, status, title, product_id, metadata)
        values (${s.booking}, ${ORG_BUSINESS}, ${s.booking}, ${type}, ${place.room}, ${`${date}T15:00:00Z`}, ${`${date}T16:30:00Z`},
          'accepted', 'Smoke visit', ${product}, ${tx.json({ groupId: id('group'), groupSeq: s.seq, groupLength: 30 })})`;
      await tx`insert into stk_accruals(org_id, source, source_id, fin_product_id, item_id, warehouse_id, qty_consumption, qty)
        values (${ORG_BUSINESS}, 'booking', ${s.booking}, ${product}, ${id(s.item)}, ${place.warehouse}, 1, 1)`;
    }
  });
}

async function facts() {
  const rows =
    await sql`select status from sched_bookings where id = any(${bookings}) order by metadata->>'groupSeq'`;
  const entries = await sql`select status, count(*)::int as n from stk_entries
    where metadata->>'sourceId' = any(${bookings}) group by status`;
  const bins =
    await sql`select item_id, qty::float8 as qty from stk_bins where item_id in (${id('vial')}, ${id('syringe')})`;
  const left = (item: string) => bins.find((b) => b.item_id === id(item))?.qty;
  return {
    statuses: rows.map((r) => String(r.status)),
    issues: Object.fromEntries(entries.map((e) => [e.status, e.n])),
    vials: left('vial'),
    syringes: left('syringe'),
  };
}

await seedVisit();
const untouched = { statuses: Array(3).fill('accepted'), issues: {}, vials: 5, syringes: 5 };
assert.deepEqual(await facts(), untouched);

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 1440, height: 1000 },
    reducedMotion: 'reduce',
  });
  context.setDefaultTimeout(60_000);
  const login = await context.request.post(`${base}/api/auth/password-login`, {
    data: {
      identifier: personaEmail('tenancy.user.owner'),
      password: qa.QA_SEED_PASSWORD ?? QA_PASSWORD,
    },
  });
  assert.equal(login.status(), 200, 'Synthetic owner login');
  const page = await context.newPage();
  const shot = (name: string) =>
    page.screenshot({ path: `${out}/${name}.png`, animations: 'disabled' });
  const writes: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() !== 'GET' && /^\/api\/(pos\/appointments|scheduling)\//.test(path))
      writes.push(`${r.method()} ${path.replace(/[\da-f-]{36}/, ':id')}`);
  });
  try {
    await page.goto(`${base}/en/pos/appointments?view=day&date=${date}`);
    await page
      .locator(bookings.map((b) => `.evt[data-booking-id="${b}"]`).join(','))
      .first()
      .click();
    await page.getByRole('button', { name: 'Mark completed', exact: true }).last().click();
    const dialog = page.getByRole('dialog', { name: 'Complete appointment', exact: true });
    const vials = dialog.getByLabel('Smoke vial', { exact: true });
    await expect(vials).toHaveCount(2);
    await expect(dialog.getByLabel('Smoke syringe', { exact: true })).toHaveCount(1);
    await shot('dialog');

    const confirm = dialog.getByRole('button', { name: 'Complete & post stock', exact: true });
    const complete = ['POST /api/pos/appointments/:id/complete'];

    // The third service changes after the dialog read it.
    await sql`update sched_bookings set updated_at = now() where id = ${bookings[2]!}`;
    await confirm.click();
    await expect(dialog.getByRole('alert')).toContainText('Visit three:');
    await shot('refused');
    assert.deepEqual(writes, complete, 'One request, refused');
    assert.deepEqual(await facts(), untouched, 'A refused visit changes nothing');
    await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(vials).toHaveCount(2);

    // 3 + 3 of the 5 vials: each fits alone, together the second is short.
    writes.length = 0;
    await vials.nth(0).fill('3');
    await vials.nth(1).fill('3');
    await shot('confirm-short');
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    const warning = page.getByRole('alert', { name: 'Missing stock', exact: true });
    await expect(warning).toContainText(
      'Visit two: Smoke vial: needs 3 unit, 2 left in stock. 2 deducted, 1 missing.',
    );
    await expect(warning).toBeInViewport({ ratio: 1 });
    await shot('completed-with-warning');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(warning).toBeInViewport({ ratio: 1 });
    await shot('completed-with-warning-phone');
    assert.deepEqual(writes, complete, 'One request, saved');
    const done = await facts();
    assert.deepEqual(done, {
      statuses: Array(3).fill('completed'),
      issues: { submitted: 3 },
      vials: 0,
      syringes: 4,
    });
    const reserved = async () =>
      (
        await sql`select count(*)::int as n from stk_accruals where source_id = any(${bookings}) and status = 'open'`
      )[0]!.n;
    assert.equal(await reserved(), 0, 'Nothing stays reserved for the missing vial');

    // The flag is on the appointment, not only in the answer; a person closes it, stock stays put.
    await page.reload();
    await page
      .locator(bookings.map((b) => `.evt[data-booking-id="${b}"]`).join(','))
      .first()
      .click();
    await expect(warning).toBeInViewport({ ratio: 1 });
    await warning.getByRole('button', { name: 'Mark as resolved', exact: true }).click();
    const ask = page.getByRole('alertdialog', {
      name: 'Mark the missing stock as resolved?',
      exact: true,
    });
    await shot('close-missing');
    await ask.getByRole('button', { name: 'Mark as resolved', exact: true }).click();
    await expect(warning).toHaveCount(0);
    await shot('closed');
    assert.deepEqual(await facts(), done, 'Closing moves no stock');
    await writeFile(`${out}/receipt.json`, JSON.stringify({ writes, done }, null, 2) + '\n');
    console.log(
      'Complete visit QA: refused as a whole, then completed in one request with one short service',
      done,
    );
  } catch (error) {
    await shot('failure').catch(() => {});
    console.error('writes so far', writes, await facts());
    throw error;
  }
} finally {
  await browser.close();
  await sql.end({ timeout: 5 });
}
