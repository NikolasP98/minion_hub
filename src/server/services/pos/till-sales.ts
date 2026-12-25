import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import { taxInPrice } from '$lib/finance/till-tax';
import { materialsUsed } from '../finance.service';
import { storedMoneyMinor } from './money';

/** The till writes both; a row with only one of them is cancelled too. */
const cancelled = sql`(voided_at is not null or status = 'void')`;

/**
 * The till sales of `[from, to)` for the result (meta spec 219): each sale once, at its full price,
 * on the day it was made. A cancelled sale counts nothing, whatever happened to the money.
 * The materials come in the same statement, so a sale never shows without materials already posted.
 */
export async function tillSales(
  ctx: CoreCtx,
  from: string,
  to: string,
  currency: string,
  taxRate: number,
  stockOn: boolean,
) {
  return withOrgCore(ctx, async (tx) => {
    const [{ prices, ...rest }] = (await tx.execute(sql`
      select
        -- Tax is rounded per sale, so equal prices can share a row.
        (select coalesce(json_agg(p), '[]') from (
          select total::text as total, count(*)::int as sales from pos_tickets
          where org_id = current_setting('app.current_org_id', true) and not ${cancelled}
            and currency = ${currency} and submitted_at >= ${from} and submitted_at < ${to}
          group by total) p) as prices,
        ${stockOn ? sql`(${materialsUsed({ from, to })})` : sql`0`} as materials,
        (select count(*)::int from pos_tickets
          where org_id = current_setting('app.current_org_id', true) and ${cancelled}
            and submitted_at >= ${from} and submitted_at < ${to}) as "cancelledTillSales",
        (select count(*)::int from pos_tickets
          where org_id = current_setting('app.current_org_id', true) and not ${cancelled}
            and currency <> ${currency}
            and submitted_at >= ${from} and submitted_at < ${to}) as "otherCurrencyTillSales",
        (select count(*)::int from fin_invoices i
          where i.org_id = current_setting('app.current_org_id', true) and not i.shadowed
            and i.status is distinct from 'void' and i.issued_at >= ${from} and i.issued_at < ${to}
            and not exists (
              select 1 from pos_tickets t
              where t.org_id = i.org_id and t.invoice_provider_ref = i.provider_ref
            )) as "unlinkedInvoices"
    `)) as unknown as Array<{
      prices: Array<{ total: string; sales: number }>;
      materials: number;
      cancelledTillSales: number;
      otherCurrencyTillSales: number;
      unlinkedInvoices: number;
    }>;
    let net = 0;
    let tax = 0;
    for (const { total, sales } of prices) {
      const price = Number(storedMoneyMinor(total));
      net += price * sales;
      tax += taxInPrice(price, taxRate) * sales;
    }
    return { net: net / 100, tax: tax / 100, ...rest };
  });
}
