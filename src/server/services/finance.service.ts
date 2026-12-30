// src/server/services/finance.service.ts
import { and, eq, desc, sql, inArray } from 'drizzle-orm';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { lockStockWrite } from './stock.service';
import { mapSusiiClient } from '$server/finance/connectors/susii-mapper';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  finInvoices,
  finInvoiceItems,
  finPayments,
  finClients,
  finSources,
  finProducts,
  finSettings,
  finSyncJobs,
} from '$server/db/pg-finance-schema';
import { docAuditLog } from '$server/db/pg-activity-schema';
import type { CanonicalInvoice } from '$server/finance/connector';
import { cached, keys, invalidateTags, tags } from '@minion-stack/cache';
import { memoRequest } from '$server/db/request-memo';
import type { Period } from '$lib/finance/period';
import { emitHubEvent } from '$server/events/emit';
import { effectiveModuleEnabled, type ModuleStates } from '$lib/modules/availability';
import type { OrgKind } from '$lib/org-kind';
import { DEFAULT_FINANCE_CURRENCY } from '$lib/finance/defaults';
import { instantParts } from '$lib/time/zoned';
import { financeSummaryMetrics } from './finance-summary.logic';
import { scopeData } from './base';

const numStr = (n: number | null) => (n == null ? null : String(n));
/** A stored numeric (string) equals an incoming amount. */
const sameAmount = (stored: string | null | undefined, next: number | null) =>
  stored === undefined
    ? false
    : stored === null
      ? next == null
      : next != null && Number(stored) === next;

export function financeCacheTags(orgId: string) {
  return tags.tenantDomain(orgId, 'finances');
}
export function bustFinanceCache(ctx: CoreCtx) {
  return invalidateTags([...financeCacheTags(ctx.tenantId)]);
}

/** Drop cached cost estimates after a stock cost activation commits. */
export function bustStockCostDomainCaches(ctx: CoreCtx) {
  return invalidateTags([
    ...financeCacheTags(ctx.tenantId),
    ...tags.tenantDomain(ctx.tenantId, 'stock'),
  ]);
}

/**
 * code → product id, for resolving invoice lines during sync.
 *
 * ★ Resolves ALIASES as well as live codes. `metadata.aliases` holds every code
 * that must still land on this product: codes retired by a merge, and codes
 * other import sources use. Without this, merging a duplicate away or renaming
 * a code makes the next sync of a historical invoice set `product_id → NULL`,
 * silently detaching that product's billing history.
 *
 * A LIVE code always beats an alias (`order by is_alias desc`, so the later
 * `Map.set` wins), so an alias can never hijack a code a real product still
 * uses — e.g. if a retired code is later re-issued to a new product.
 *
 * ★ The `as a(code)` COLUMN alias in the lateral is mandatory. Writing
 * `... end) as code` names the lateral TABLE instead, and bare `code` then
 * silently resolves to `p.code`, so every "alias" row returns the product's own
 * live code and the whole mechanism becomes a no-op with no error anywhere.
 * That shipped once; 393 real invoice lines stopped resolving. Guarded by
 * finance-product-aliases.test.ts.
 */
export function loadProductMap(ctx: CoreCtx): Promise<Map<string, string>> {
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      select code, id, is_alias from (
        -- NOTE the a(code) COLUMN alias is mandatory; see the jsdoc above.
        -- (No backticks in here: this is inside a JS template literal.)
        select a.code, p.id, 1 as is_alias
          from fin_products p,
               lateral jsonb_array_elements_text(
                 case when jsonb_typeof(p.metadata -> 'aliases') = 'array'
                      then p.metadata -> 'aliases' else '[]'::jsonb end) as a(code)
         where p.org_id = ${ctx.tenantId}
        union all
        select code, id, 0 as is_alias
          from fin_products where org_id = ${ctx.tenantId}
      ) t
      order by is_alias desc`)) as unknown as Array<{ code: string; id: string }>;
    return new Map(rows.map((r) => [String(r.code), String(r.id)]));
  });
}

// One namespace for both providers, including a Susii job's checkpoint and
// connection replacement. The lock lasts through the surrounding commit.
export function lockFinanceImport(tx: CoreTx, orgId: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`finance-import:${orgId}`}, 0))`,
  );
}

/** Upsert a whole page of canonical invoices in ONE org-scoped transaction using
 *  set-based multi-row statements. ~100× fewer round-trips than per-invoice.
 *
 *  Temporary SUSII → SUNAT bridge: SIRE is document-only, while the existing
 *  SUSII invoice owns the richer operational line items. A SIRE row with the
 *  same document_id is therefore attached as source metadata to that existing
 *  invoice instead of inserted as a duplicate. The matched invoice never enters
 *  the child replacement path below, so its SUSII items/payments stay intact.
 *
 *  TODO(handoff): Replace metadata.sourceOverlays with provider-neutral
 *  fin_invoice_source_refs; see proposals/2026-08-20-hub-finance-provider-source-refs.md.
 */
export async function upsertInvoicesBatch(
  ctx: CoreCtx,
  invoices: CanonicalInvoice[],
  productMap: Map<string, string> = new Map(),
  lockedTransaction?: CoreTx,
): Promise<void> {
  if (invoices.length === 0) return;
  // Dedupe invoices by providerRef (last-wins) to prevent ON CONFLICT DO UPDATE
  // from seeing the same conflict target twice in one statement (Postgres error).
  const invMap = new Map<string, CanonicalInvoice>();
  for (const inv of invoices) invMap.set(inv.providerRef, inv);
  const deduped = [...invMap.values()];
  const write = async (tx: CoreTx) => {
    let pending = deduped;
    const overlays: Array<{ targetId: string; invoice: CanonicalInvoice }> = [];
    let overlaysChanged = 0;
    const sunatCandidates = deduped.filter(
      (inv) => inv.provider === 'sunat-sire' && inv.documentId != null,
    );
    if (sunatCandidates.length > 0) {
      const incomingByDocument = new Map<string, CanonicalInvoice>();
      for (const inv of sunatCandidates) {
        const documentId = inv.documentId!;
        if (incomingByDocument.has(documentId)) {
          throw new Error(`ambiguous SUNAT document identity in one page: ${documentId}`);
        }
        incomingByDocument.set(documentId, inv);
      }

      const existing = await tx
        .select({ id: finInvoices.id, documentId: finInvoices.documentId })
        .from(finInvoices)
        .where(
          and(
            eq(finInvoices.orgId, ctx.tenantId),
            eq(finInvoices.provider, 'susii'),
            inArray(finInvoices.documentId, [...incomingByDocument.keys()]),
          ),
        );
      const targetByDocument = new Map<string, string>();
      for (const row of existing) {
        if (!row.documentId) continue;
        const previousId = targetByDocument.get(row.documentId);
        if (previousId) {
          throw new Error(
            `ambiguous SUSII document identity: ${row.documentId} (invoices ${previousId}, ${row.id})`,
          );
        }
        targetByDocument.set(row.documentId, row.id);
      }

      for (const inv of sunatCandidates) {
        const targetId = targetByDocument.get(inv.documentId!);
        if (targetId) overlays.push({ targetId, invoice: inv });
      }
      if (overlays.length > 0) {
        const syncedAt = new Date().toISOString();
        const overlayValues = sql.join(
          overlays.map(
            ({ targetId, invoice }) =>
              sql`(${targetId}::uuid, ${JSON.stringify({
                providerRef: invoice.providerRef,
                documentId: invoice.documentId,
                syncedAt,
                record: invoice.metadata,
              })}::jsonb)`,
          ),
          sql`, `,
        );
        // Spec 207: only an overlay whose SUNAT data differs is written and logged. syncedAt
        // alone is not a change (it used to log ~2,850 identical rows a day). `o` is the row
        // before this statement, so `old` is the real previous providerRef.
        const changed = (await tx.execute(sql`
          update fin_invoices as i
             set metadata = coalesce(i.metadata, '{}'::jsonb)
                   || jsonb_build_object(
                        'sourceOverlays',
                        coalesce(i.metadata -> 'sourceOverlays', '{}'::jsonb)
                          || jsonb_build_object('sunat-sire', v.source)
                      ),
                 synced_at = now()
            from (values ${overlayValues}) as v(id, source), fin_invoices as o
           where i.id = v.id
             and o.id = i.id
             and i.org_id = ${ctx.tenantId}
             and (o.metadata -> 'sourceOverlays' -> 'sunat-sire') - 'syncedAt'
                   is distinct from v.source - 'syncedAt'
          returning i.id, o.metadata -> 'sourceOverlays' -> 'sunat-sire' ->> 'providerRef' as old_ref`)) as unknown as Array<{
          id: string;
          old_ref: string | null;
        }>;
        const oldRefById = new Map([...changed].map((row) => [row.id, row.old_ref]));
        overlaysChanged = oldRefById.size;
        if (overlaysChanged > 0) {
          await tx.insert(docAuditLog).values(
            overlays
              .filter(({ targetId }) => oldRefById.has(targetId))
              .map(({ targetId, invoice }) => ({
                orgId: ctx.tenantId,
                refType: 'fin_invoice',
                refId: targetId,
                op: 'update',
                changes: [
                  {
                    field: 'sourceOverlays.sunat-sire',
                    label: 'SUNAT SIRE source',
                    old: oldRefById.get(targetId) ?? null,
                    new: invoice.providerRef,
                  },
                ],
                actorId: null,
                actorName: 'connector:sunat-sire',
              })),
          );
        }
        const overlaidRefs = new Set(overlays.map(({ invoice }) => invoice.providerRef));
        pending = deduped.filter((inv) => !overlaidRefs.has(inv.providerRef));
      }
    }

    if (pending.length === 0) {
      await emitHubEvent(tx, {
        type: 'finance.invoices_upserted',
        orgId: ctx.tenantId,
        created: 0,
        updated: overlaysChanged,
      });
      return;
    }

    // Read corrections before upserting clients, which are shared across invoices and pages.
    const preservedClientIds = new Map<string, string | null>();
    const susiiRefs = pending
      .filter((inv) => inv.provider === 'susii')
      .map((inv) => inv.providerRef);
    if (susiiRefs.length) {
      const prior = await tx
        .select({
          ref: finInvoices.providerRef,
          number: finInvoices.number,
          name: finInvoices.clientName,
          document: finInvoices.clientDocNumber,
          metadata: finInvoices.metadata,
          clientId: finInvoices.clientId,
          client: {
            provider: finClients.provider,
            ref: finClients.providerRef,
            name: finClients.name,
            document: finClients.docNumber,
            metadata: finClients.metadata,
          },
        })
        .from(finInvoices)
        .leftJoin(
          finClients,
          and(eq(finClients.orgId, finInvoices.orgId), eq(finClients.id, finInvoices.clientId)),
        )
        .where(
          and(
            eq(finInvoices.orgId, ctx.tenantId),
            eq(finInvoices.provider, 'susii'),
            inArray(finInvoices.providerRef, susiiRefs),
          ),
        );
      const byRef = new Map(prior.map((row) => [row.ref, row]));
      pending = pending.map((invoice) => {
        if (invoice.provider !== 'susii') return invoice;
        // Save Susii's normalized values before applying the local edits.
        const susiiCustomer = {
          ref: invoice.client?.providerRef ?? null,
          name: invoice.clientName,
          document: invoice.clientDocNumber,
        };
        const metadata = { ...invoice.metadata, susiiCustomer };
        const previous = byRef.get(invoice.providerRef);
        if (!previous) return { ...invoice, metadata };

        const raw = previous.metadata as {
          number?: unknown;
          susiiCustomer?: typeof susiiCustomer;
        } | null;
        const lastCustomer = raw?.susiiCustomer;
        const linkedClient = previous.client;
        // A legacy invoice has no source snapshot. Only a matching correction on
        // its customer row provides evidence that its customer fields were edited.
        const legacySource =
          !lastCustomer && linkedClient?.provider === 'susii'
            ? mapSusiiClient(linkedClient.metadata)
            : null;
        const reassigned =
          lastCustomer &&
          (lastCustomer.ref !== (linkedClient?.ref ?? null) ||
            (linkedClient && linkedClient.provider !== 'susii'));
        const keepName = lastCustomer
          ? previous.name !== lastCustomer.name
          : legacySource &&
            previous.name === linkedClient?.name &&
            previous.name !== legacySource.name;
        const keepDocument = lastCustomer
          ? previous.document !== lastCustomer.document
          : legacySource &&
            previous.document === linkedClient?.document &&
            previous.document !== legacySource.docNumber;
        if (reassigned || keepName || keepDocument) {
          preservedClientIds.set(invoice.providerRef, previous.clientId);
        }
        const lastNumber = raw?.number == null ? null : String(raw.number);
        return {
          ...invoice,
          metadata,
          number: previous.number === lastNumber ? invoice.number : previous.number,
          clientName: reassigned || keepName ? previous.name : invoice.clientName,
          clientDocNumber: reassigned || keepDocument ? previous.document : invoice.clientDocNumber,
        };
      });
    }

    // 1. Clients (dedupe by providerRef within the page).
    const clients = new Map<string, CanonicalInvoice['client']>();
    for (const inv of pending) if (inv.client) clients.set(inv.client.providerRef, inv.client);
    const clientIdByRef = new Map<string, string>();
    if (clients.size) {
      const susiiClientRefs = [...clients.values()]
        .filter((client) => client?.provider === 'susii')
        .map((client) => client!.providerRef);
      if (susiiClientRefs.length) {
        const previousClients = await tx
          .select()
          .from(finClients)
          .where(
            and(
              eq(finClients.orgId, ctx.tenantId),
              eq(finClients.provider, 'susii'),
              inArray(finClients.providerRef, susiiClientRefs),
            ),
          );
        for (const previous of previousClients) {
          const incoming = clients.get(previous.providerRef);
          if (incoming?.provider !== 'susii') continue;
          const source = mapSusiiClient(previous.metadata);
          clients.set(previous.providerRef, {
            ...incoming,
            name: previous.name === (source?.name ?? null) ? incoming.name : previous.name,
            docNumber:
              previous.docNumber === (source?.docNumber ?? null)
                ? incoming.docNumber
                : previous.docNumber,
          });
        }
      }
      const rows = await tx
        .insert(finClients)
        .values(
          [...clients.values()].map((c) => ({
            orgId: ctx.tenantId,
            provider: c!.provider,
            providerRef: c!.providerRef,
            name: c!.name,
            docType: c!.docType,
            docNumber: c!.docNumber,
            email: c!.email,
            phone: c!.phone,
            metadata: c!.metadata,
          })),
        )
        .onConflictDoUpdate({
          target: [finClients.orgId, finClients.provider, finClients.providerRef],
          set: {
            name: sql`excluded.name`,
            docType: sql`excluded.doc_type`,
            // Never clobber a curated DNI with a source blank: the mapper nulls
            // SUSII's placeholder, so coalesce keeps the existing value when the
            // incoming doc is empty, and takes the source value when it's real.
            docNumber: sql`coalesce(excluded.doc_number, ${finClients.docNumber})`,
            email: sql`excluded.email`,
            phone: sql`excluded.phone`,
            metadata: sql`excluded.metadata`,
          },
        })
        .returning({ providerRef: finClients.providerRef, id: finClients.id });
      for (const r of rows) clientIdByRef.set(r.providerRef, r.id);
    }

    // Spec 207: the stored totals before the upsert, so a re-synced invoice is logged as an
    // "update" only when its total moved, with the real old value.
    const priorTotal = new Map(
      (
        await tx
          .select({
            provider: finInvoices.provider,
            providerRef: finInvoices.providerRef,
            total: finInvoices.total,
          })
          .from(finInvoices)
          .where(
            and(
              eq(finInvoices.orgId, ctx.tenantId),
              inArray(
                finInvoices.providerRef,
                pending.map((inv) => inv.providerRef),
              ),
            ),
          )
      ).map((row) => [`${row.provider}\u0000${row.providerRef}`, row.total]),
    );

    // 2. Invoices (resolve client_id from step 1).
    const invRows = await tx
      .insert(finInvoices)
      .values(
        pending.map((inv) => ({
          orgId: ctx.tenantId,
          provider: inv.provider,
          providerRef: inv.providerRef,
          number: inv.number,
          documentId: inv.documentId,
          issuedAt: inv.issuedAt ? new Date(inv.issuedAt) : null,
          clientId:
            inv.provider === 'susii' && preservedClientIds.has(inv.providerRef)
              ? (preservedClientIds.get(inv.providerRef) ?? null)
              : inv.client
                ? (clientIdByRef.get(inv.client.providerRef) ?? null)
                : null,
          clientName: inv.clientName,
          clientDocType: inv.clientDocType,
          clientDocNumber: inv.clientDocNumber,
          clientEmail: inv.clientEmail,
          currency: inv.currency,
          subtotal: numStr(inv.subtotal),
          tax: numStr(inv.tax),
          discount: numStr(inv.discount),
          total: numStr(inv.total),
          status: inv.status,
          seller: inv.seller,
          note: inv.note,
          metadata: inv.metadata,
          syncedAt: new Date(),
        })),
      )
      .onConflictDoUpdate({
        target: [finInvoices.orgId, finInvoices.provider, finInvoices.providerRef],
        set: {
          number: sql`excluded.number`,
          documentId: sql`excluded.document_id`,
          issuedAt: sql`excluded.issued_at`,
          clientId: sql`excluded.client_id`,
          clientName: sql`excluded.client_name`,
          clientDocType: sql`excluded.client_doc_type`,
          clientDocNumber: sql`excluded.client_doc_number`,
          clientEmail: sql`excluded.client_email`,
          currency: sql`excluded.currency`,
          subtotal: sql`excluded.subtotal`,
          tax: sql`excluded.tax`,
          discount: sql`excluded.discount`,
          total: sql`excluded.total`,
          status: sql`excluded.status`,
          seller: sql`excluded.seller`,
          note: sql`excluded.note`,
          metadata: sql`case
            when excluded.provider = 'susii'
              and ${finInvoices.documentId} is not distinct from excluded.document_id
              and ${finInvoices.metadata} ? 'sourceOverlays'
              then coalesce(excluded.metadata, '{}'::jsonb)
                || jsonb_build_object('sourceOverlays', ${finInvoices.metadata} -> 'sourceOverlays')
            else excluded.metadata end`,
          syncedAt: sql`excluded.synced_at`,
        },
      })
      .returning({
        providerRef: finInvoices.providerRef,
        id: finInvoices.id,
        // ON CONFLICT DO UPDATE always RETURNING-s a row; xmax=0 is the standard
        // Postgres trick to tell "just inserted" (create) from "hit the conflict
        // and updated" (update) without a pre-image SELECT per row.
        inserted: sql<boolean>`(xmax = 0)`,
      });
    const invIdByRef = new Map(invRows.map((r) => [r.providerRef, r.id]));
    const invoiceIds = [...invIdByRef.values()];

    // Audit trail: one set-based insert for the whole page. `create` rows get no diff; an
    // `update` row is written only when the total moved (a re-sync of an unchanged invoice
    // used to log one row per invoice per run).
    const auditRows = invRows.flatMap((r) => {
      const inv = invMap.get(r.providerRef);
      const old = inv ? priorTotal.get(`${inv.provider}\u0000${inv.providerRef}`) : undefined;
      if (inv && !r.inserted && sameAmount(old, inv.total)) return [];
      return [
        {
          orgId: ctx.tenantId,
          refType: 'fin_invoice',
          refId: r.id,
          op: r.inserted ? 'create' : 'update',
          changes:
            r.inserted || !inv
              ? []
              : [
                  {
                    field: 'total',
                    label: 'Total',
                    old: old == null ? null : Number(old),
                    new: inv.total,
                  },
                ],
          actorId: null,
          actorName: `connector:${inv?.provider ?? 'connector'}`,
        },
      ];
    });
    if (auditRows.length > 0) await tx.insert(docAuditLog).values(auditRows);

    // 3. Replace children for these invoices (set-based delete + multi-row insert).
    await tx.delete(finInvoiceItems).where(inArray(finInvoiceItems.invoiceId, invoiceIds));
    const itemRows = pending.flatMap((inv) => {
      const invoiceId = invIdByRef.get(inv.providerRef);
      if (!invoiceId) return [];
      return inv.items.map((it) => ({
        orgId: ctx.tenantId,
        invoiceId,
        productId: it.code ? (productMap.get(it.code) ?? null) : null,
        code: it.code,
        description: it.description,
        category: it.category,
        quantity: numStr(it.quantity),
        unitPrice: numStr(it.unitPrice),
        discount: numStr(it.discount),
        tax: numStr(it.tax),
        total: numStr(it.total),
        metadata: it.metadata,
      }));
    });
    if (itemRows.length) await tx.insert(finInvoiceItems).values(itemRows);

    await tx.delete(finPayments).where(inArray(finPayments.invoiceId, invoiceIds));
    const payRows = pending.flatMap((inv) => {
      const invoiceId = invIdByRef.get(inv.providerRef);
      if (!invoiceId) return [];
      return inv.payments.map((p) => ({
        orgId: ctx.tenantId,
        invoiceId,
        providerRef: p.providerRef,
        method: p.method,
        paidAt: p.paidAt ? new Date(p.paidAt) : null,
        amount: numStr(p.amount),
        status: p.status,
        metadata: p.metadata,
      }));
    });
    if (payRows.length) await tx.insert(finPayments).values(payRows);

    // Safety net behind the overlay bridge above: a sunat-sire ROW that
    // nonetheless coexists with a susii twin (e.g. it was inserted before the
    // susii row existed) is shadowed so doc-level reads never double-count.
    // Idempotent and org-wide (~4k rows) — one statement per batch.
    await tx.execute(sql`
      update fin_invoices f set shadowed = true
       where f.org_id = ${ctx.tenantId} and f.provider = 'sunat-sire' and not f.shadowed
         and exists (select 1 from fin_invoices s
                      where s.org_id = f.org_id and s.document_id = f.document_id
                        and s.provider = 'susii' and s.document_id is not null)`);

    const created = invRows.filter((r) => r.inserted).length;
    await emitHubEvent(tx, {
      type: 'finance.invoices_upserted',
      orgId: ctx.tenantId,
      created,
      updated: invRows.length - created + overlaysChanged,
    });
  };
  if (lockedTransaction) return write(lockedTransaction);
  return withOrgCore(ctx, async (tx) => {
    await lockFinanceImport(tx, ctx.tenantId);
    await write(tx);
  });
}

/** Single-invoice convenience (tests / any non-batch caller). */
export async function upsertInvoice(ctx: CoreCtx, inv: CanonicalInvoice): Promise<void> {
  await upsertInvoicesBatch(ctx, [inv]);
}

export interface PageOpts {
  limit?: number;
  offset?: number;
  /** Filter to one CRM contact's records via the shared party spine (Connections
   *  "count → filtered list"). Resolves contact → party → fin_clients. */
  contactId?: string;
  /** Free-text search over number / document id / client name (invoice picker, spec S6). */
  q?: string;
}

export interface InvoiceListRow {
  id: string;
  number: string | null;
  documentId: string | null;
  issuedAt: Date | null;
  clientName: string | null;
  clientDocNumber: string | null;
  total: string | null;
  discount: string | null;
  status: string | null;
  /** CRM contact resolved via the party spine (client → party → contact), so the
   *  Client/DNI columns can deep-link to /crm/[id]. Null when unlinked. */
  crmContactId: string | null;
}

/**
 * Paged invoice list. Server-side limit/offset on the (org_id, issued_at) index;
 * projects only the columns the list table renders. Returns the page rows plus
 * the total row count so the UI can drive "load more" / pagination.
 */
export function listInvoices(
  ctx: CoreCtx,
  opts: PageOpts = {},
): Promise<{ rows: InvoiceListRow[]; total: number }> {
  // ponytail: 10k ceiling so the invoices view can client-side sort/filter the
  // whole set (like CRM customers). Re-introduce server paging past that.
  const limit = Math.min(opts.limit ?? 60, 10_000);
  const offset = Math.max(opts.offset ?? 0, 0);
  // Contact filter via the party spine: invoices whose client shares the
  // contact's party. Null when no contact requested.
  const contactCond = opts.contactId
    ? sql`${finInvoices.clientId} in (
        select fc.id from fin_clients fc
        join crm_contacts c on c.party_id = fc.party_id and c.party_id is not null
        where c.id = ${opts.contactId} and c.org_id = ${ctx.tenantId})`
    : undefined;
  const term = opts.q?.trim();
  const qCond = term
    ? sql`(${finInvoices.number} ilike ${'%' + term + '%'}
        or ${finInvoices.documentId} ilike ${'%' + term + '%'}
        or ${finInvoices.clientName} ilike ${'%' + term + '%'})`
    : undefined;
  const where = and(
    eq(finInvoices.orgId, ctx.tenantId),
    eq(finInvoices.shadowed, false),
    contactCond,
    qCond,
  );
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        id: finInvoices.id,
        number: finInvoices.number,
        documentId: finInvoices.documentId,
        issuedAt: finInvoices.issuedAt,
        // A POS-bridged / SUNAT-direct invoice stores only the client link, so
        // the name falls back to the finance client record, then to the party
        // spine — a client that exists must never read as "—" on the list.
        clientName: sql<string | null>`coalesce(
          nullif(${finInvoices.clientName}, ''),
          (select coalesce(nullif(fc.name, ''), p.name)
             from fin_clients fc
             left join parties p on p.id = fc.party_id
            where fc.id = ${finInvoices.clientId}
            limit 1))`,
        clientDocNumber: sql<string | null>`coalesce(
          nullif(${finInvoices.clientDocNumber}, ''),
          (select coalesce(nullif(fc.doc_number, ''), p.doc_number)
             from fin_clients fc
             left join parties p on p.id = fc.party_id
            where fc.id = ${finInvoices.clientId}
            limit 1))`,
        // Reconstruct Σitems + tax − discount when the stored total is null/0
        // (imported invoices leave it unpopulated). See effTotal() for the rationale.
        total: sql<string | null>`${effTotal()}`,
        discount: finInvoices.discount,
        status: finInvoices.status,
        // Correlated subquery (not a join) so an invoice stays one row even if a
        // party maps to >1 contact. Resolves client → party → CRM contact id.
        crmContactId: sql<string | null>`(
          select c.id from fin_clients fc
          join crm_contacts c on c.party_id = fc.party_id
            and c.party_id is not null and c.org_id = ${ctx.tenantId}
          where fc.id = ${finInvoices.clientId}
          limit 1)`,
      })
      .from(finInvoices)
      .where(where)
      .orderBy(desc(finInvoices.issuedAt))
      .limit(limit)
      .offset(offset);
    const [{ total }] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(finInvoices)
      .where(where);
    return { rows, total };
  });
}

/**
 * Batched id→display-label lookup (booking edit form / hover card / bookings
 * list, spec S6) — a compact reference without loading the full invoice row.
 */
export async function getInvoiceLabelsByIds(
  ctx: CoreCtx,
  ids: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        id: finInvoices.id,
        documentId: finInvoices.documentId,
        number: finInvoices.number,
      })
      .from(finInvoices)
      .where(and(eq(finInvoices.orgId, ctx.tenantId), inArray(finInvoices.id, unique)));
    return new Map(rows.map((r) => [r.id, r.documentId ?? r.number ?? r.id]));
  });
}

export async function getInvoice(ctx: CoreCtx, id: string) {
  return withOrgCore(ctx, async (tx) => {
    const [invoice] = await tx
      .select()
      .from(finInvoices)
      .where(and(eq(finInvoices.id, id), eq(finInvoices.orgId, ctx.tenantId)))
      .limit(1);
    if (!invoice) return null;
    const items = await tx.select().from(finInvoiceItems).where(eq(finInvoiceItems.invoiceId, id));
    const payments = await tx.select().from(finPayments).where(eq(finPayments.invoiceId, id));
    // Resolve the CRM contact (client → party → contact) so the detail view can
    // deep-link the client name to /crm/[id]. Null when unlinked.
    const [link] = invoice.clientId
      ? ((await tx.execute(sql`
          select c.id from fin_clients fc
          join crm_contacts c on c.party_id = fc.party_id
            and c.party_id is not null and c.org_id = ${ctx.tenantId}
          where fc.id = ${invoice.clientId}
          limit 1`)) as unknown as Array<{ id: string }>)
      : [];
    return { invoice, items, payments, crmContactId: link?.id ?? null };
  });
}

// ---- org finance settings (currency / tax rate / exchange rate) ----

export interface FinSettings {
  currency: string;
  taxRate: number; // IGV as a fraction (0.18 = 18%)
  /** IANA business timezone — defines what a calendar "day" means in reports. */
  timezone: string;
  fxBase: string;
  fxQuote: string;
  fxMode: 'auto' | 'manual';
  fxManualRate: number | null;
  fxAutoRate: number | null;
  fxSource: string | null;
  fxUpdatedAt: string | null;
  /** effective rate = manual override when in manual mode, else the auto value */
  fxRate: number | null;
}

export const DEFAULT_FIN_SETTINGS: Readonly<FinSettings> = Object.freeze({
  currency: DEFAULT_FINANCE_CURRENCY,
  taxRate: 0.18,
  timezone: 'America/Lima',
  fxBase: 'USD',
  fxQuote: 'PEN',
  fxMode: 'auto',
  fxManualRate: null,
  fxAutoRate: null,
  fxSource: null,
  fxUpdatedAt: null,
  fxRate: null,
});

function mapFinSettings(row: typeof finSettings.$inferSelect): FinSettings {
  const mode = row.fxMode === 'manual' ? 'manual' : 'auto';
  const manual = row.fxManualRate != null ? Number(row.fxManualRate) : null;
  const auto = row.fxAutoRate != null ? Number(row.fxAutoRate) : null;
  return {
    currency: row.currency,
    taxRate: Number(row.taxRate),
    timezone: row.timezone,
    fxBase: row.fxBase,
    fxQuote: row.fxQuote,
    fxMode: mode,
    fxManualRate: manual,
    fxAutoRate: auto,
    fxSource: row.fxSource,
    fxUpdatedAt: row.fxUpdatedAt ? row.fxUpdatedAt.toISOString() : null,
    fxRate: mode === 'manual' ? manual : auto,
  };
}

export async function getFinSettings(ctx: CoreCtx): Promise<FinSettings> {
  // GET-only memoisation (brief-debloat-c §3): multiple independent service
  // calls read this same row per request (e.g. pos/catalog's coverage + cost
  // helpers) — a no-op passthrough outside a GET (see requestMemoHandle).
  const row = await memoRequest(`fin-settings:${ctx.tenantId}`, async () => {
    const [r] = await withOrgCore(ctx, (tx) =>
      tx.select().from(finSettings).where(eq(finSettings.orgId, ctx.tenantId)).limit(1),
    );
    return r;
  });
  return row ? mapFinSettings(row) : { ...DEFAULT_FIN_SETTINGS };
}

export async function updateFinSettings(
  ctx: CoreCtx,
  patch: Partial<FinSettings>,
): Promise<FinSettings> {
  // Validate the fields a user can set. taxRate is a fraction in [0, 1);
  // exchange rates must be positive when provided.
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.currency != null) set.currency = String(patch.currency).toUpperCase().slice(0, 8);
  if (patch.timezone != null) {
    const tz = String(patch.timezone);
    // Reject anything Intl can't resolve — a bad zone would silently shift every
    // reported day boundary.
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      throw new Error(`unknown timezone: ${tz}`);
    }
    set.timezone = tz;
  }
  if (patch.taxRate != null) {
    const t = Number(patch.taxRate);
    if (!Number.isFinite(t) || t < 0 || t >= 1)
      throw new Error('taxRate must be a fraction in [0, 1)');
    set.taxRate = String(t);
  }
  if (patch.fxMode != null) {
    if (patch.fxMode !== 'auto' && patch.fxMode !== 'manual')
      throw new Error('fxMode must be auto|manual');
    set.fxMode = patch.fxMode;
  }
  if (patch.fxManualRate !== undefined) {
    if (patch.fxManualRate === null) set.fxManualRate = null;
    else {
      const r = Number(patch.fxManualRate);
      if (!Number.isFinite(r) || r <= 0) throw new Error('fxManualRate must be a positive number');
      set.fxManualRate = String(r);
    }
  }
  // Gate pair first: timezone / first-row creation feeds receipt_period_v1 admission (spec 124).
  const [row] = await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    return tx
      .insert(finSettings)
      .values({ orgId: ctx.tenantId, ...(set as Record<string, never>) })
      .onConflictDoUpdate({ target: finSettings.orgId, set })
      .returning();
  });
  return mapFinSettings(row);
}

/**
 * Fetch the live USD→PEN rate from a free, keyless source and store it as the
 * auto rate. Fixed URL (no user input → no SSRF surface); short timeout so a
 * slow upstream can't hang the request. Returns the refreshed settings.
 */
export async function refreshExchangeRate(ctx: CoreCtx): Promise<FinSettings> {
  const current = await getFinSettings(ctx);
  const base = current.fxBase || 'USD';
  const quote = current.fxQuote || 'PEN';
  const source = 'open.er-api.com';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let rate: number;
  try {
    const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`, {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`exchange source returned ${res.status}`);
    const data = (await res.json()) as { result?: string; rates?: Record<string, number> };
    const r = data?.rates?.[quote];
    if (data?.result !== 'success' || typeof r !== 'number' || !Number.isFinite(r) || r <= 0) {
      throw new Error(`no ${quote} rate in exchange response`);
    }
    rate = r;
  } finally {
    clearTimeout(timer);
  }
  // The remote fetch is done; only the local write takes the gate pair (first-row creation can change policy_unverified).
  const [row] = await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    return tx
      .insert(finSettings)
      .values({
        orgId: ctx.tenantId,
        fxAutoRate: String(rate),
        fxSource: source,
        fxUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: finSettings.orgId,
        set: {
          fxAutoRate: String(rate),
          fxSource: source,
          fxUpdatedAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();
  });
  return mapFinSettings(row);
}

export async function getSource(ctx: CoreCtx, provider: string) {
  return withOrgCore(ctx, async (tx) => {
    const [s] = await tx
      .select()
      .from(finSources)
      .where(and(eq(finSources.orgId, ctx.tenantId), eq(finSources.provider, provider)))
      .limit(1);
    return s ?? null;
  });
}

/** Returns true when the source row already has encrypted credentials stored. */
export function sourceHasCredentials(source: { secretRefs?: unknown } | null | undefined): boolean {
  const refs = source?.secretRefs as Record<string, unknown> | null | undefined;
  return (
    typeof refs?.ciphertext === 'string' &&
    refs.ciphertext.length > 0 &&
    typeof refs.iv === 'string' &&
    refs.iv.length > 0
  );
}

export async function upsertSource(
  ctx: CoreCtx,
  provider: string,
  data: { config: Record<string, unknown>; secretRefs: Record<string, unknown>; enabled: boolean },
) {
  await withOrgCore(ctx, async (tx) => {
    let businessChanged = false;
    if (provider === 'susii') {
      await lockFinanceImport(tx, ctx.tenantId);
      const [existing] = await tx
        .select({ config: finSources.config })
        .from(finSources)
        .where(and(eq(finSources.orgId, ctx.tenantId), eq(finSources.provider, provider)));
      const oldBusiness = (existing?.config as Record<string, unknown> | undefined)?.businessId;
      businessChanged = !!existing && String(oldBusiness) !== String(data.config.businessId);
      const sourceJobs = and(
        eq(finSyncJobs.orgId, ctx.tenantId),
        eq(finSyncJobs.provider, provider),
      );
      if (businessChanged || !data.enabled) {
        await tx
          .update(finSyncJobs)
          .set({
            status: 'cancelled',
            cancelRequested: true,
            finishedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(and(sourceJobs, inArray(finSyncJobs.status, ['queued', 'running'])));
      }
      if (businessChanged) {
        await tx
          .update(finSyncJobs)
          .set({ pageCursor: null })
          .where(and(sourceJobs, eq(finSyncJobs.status, 'failed')));
      }
    }
    await tx
      .insert(finSources)
      .values({ orgId: ctx.tenantId, provider, ...data, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [finSources.orgId, finSources.provider],
        set: {
          ...data,
          ...(businessChanged ? { watermark: null, lastSyncAt: null, lastStatus: null } : {}),
          lastProbeAt: null,
          lastProbeStatus: null,
          lastProbeMessage: null,
          updatedAt: new Date(),
        },
      });
  });
}

export async function setSourceProbe(
  ctx: CoreCtx,
  provider: string,
  probe: { status: 'valid' | 'invalid' | 'unavailable'; message: string },
) {
  await withOrgCore(ctx, (tx) =>
    tx
      .update(finSources)
      .set({
        lastProbeAt: new Date(),
        lastProbeStatus: probe.status,
        lastProbeMessage: probe.message.slice(0, 300),
        updatedAt: new Date(),
      })
      .where(and(eq(finSources.orgId, ctx.tenantId), eq(finSources.provider, provider))),
  );
}

export async function setSourceSync(
  ctx: CoreCtx,
  provider: string,
  s: { watermark: string; status: string },
) {
  await withOrgCore(ctx, (tx) =>
    tx
      .update(finSources)
      .set({
        watermark: s.watermark,
        lastStatus: s.status,
        lastSyncAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(finSources.orgId, ctx.tenantId), eq(finSources.provider, provider))),
  );
}

/**
 * Effective invoice total: the stored `total` when real, else reconstructed as
 * Σ(line items) + tax − discount. Imported (SUSII) invoices leave `total` null/0
 * though items/tax/discount are present — verified to match recorded payments for
 * 100% of the null-total rows. Keep in sync with listInvoices + the detail view.
 * ponytail: correlated subquery; swap for a grouped item-sum CTE if a dashboard
 * query gets slow (all these are Valkey-cached, so unlikely to matter).
 */
// Outer refs are qualified (default `fin_invoices.`) so the correlated `invoice_id`
// resolves to the outer invoice, not the subquery's own `fin_invoice_items.id`.
function effTotal(alias = 'fin_invoices') {
  const a = `${alias}.`;
  // round(…, 2): line items are stored as repeating decimals (e.g. 1525.4237…), so
  // the reconstructed sum carries float noise — snap it to money precision.
  return sql`round(coalesce(nullif(${sql.raw(a)}total::numeric, 0),
    (select sum(it.total::numeric) from fin_invoice_items it where it.invoice_id = ${sql.raw(a)}id)
      + coalesce(${sql.raw(a)}tax::numeric, 0) - coalesce(${sql.raw(a)}discount::numeric, 0)), 2)`;
}

/**
 * Customer grouping key: the real DNI, else fall back to client_id. Treats the
 * placeholder DNI '00000000' (walk-ins / no-DNI boletas) as "no doc" so those
 * invoices group per-client instead of collapsing 200+ distinct people into one
 * mega-client. Keep in sync across every client aggregate below.
 */
function clientKey(alias = 'fin_invoices') {
  const a = `${alias}.`;
  return sql`coalesce(nullif(${sql.raw(a)}client_doc_number, '00000000'), ${sql.raw(a)}client_id::text)`;
}

/** Per-client revenue aggregate (for the Clients list page). */
export async function clientRevenueRows(ctx: CoreCtx) {
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      select ${clientKey()} as client_doc_number, max(client_name) as name, count(*)::int as invoices,
             coalesce(sum(${effTotal()}), 0)::float8 as revenue, max(issued_at) as last
      from fin_invoices
      where org_id = ${ctx.tenantId} and not shadowed and status is distinct from 'void' and (client_doc_number is not null or client_id is not null)
      group by ${clientKey()} order by revenue desc limit 500
    `)) as unknown as Array<{
      client_doc_number: unknown;
      name: unknown;
      invoices: unknown;
      revenue: unknown;
      last: unknown;
    }>;
    return rows.map((r) => ({
      docNumber: String(r.client_doc_number),
      name: r.name != null ? String(r.name) : null,
      invoices: Number(r.invoices),
      revenue: Number(r.revenue),
      last: r.last != null ? String(r.last) : null,
    }));
  });
}

// ── Period-scoped, Valkey-cached dashboard aggregates ──────────────────────

function periodWhere(p: Period, alias = '') {
  const c = alias ? `${alias}.` : '';
  const conds = [
    sql`${sql.raw(c)}org_id = current_setting('app.current_org_id', true)`,
    // Cross-provider dedup: a SIRE row shadowed by its susii twin never counts.
    sql`${sql.raw(c)}shadowed = false`,
  ];
  if (p.from) conds.push(sql`${sql.raw(c)}issued_at >= ${p.from}`);
  // INCLUSIVE of the whole `to` day. `p.to` arrives already resolved by
  // resolvePeriodWindow() to the exclusive start of the next day in the org's
  // business timezone, so a plain `<` is both correct and index-friendly.
  if (p.to) conds.push(sql`${sql.raw(c)}issued_at < ${p.to}`);
  return sql.join(conds, sql` and `);
}

const ck = (org: string, name: string, p: Period, timezone?: string) =>
  keys.hub(`fin-${name}`, {
    t: org,
    d: scopeData({
      f: p.from ?? '',
      e: p.to ?? '',
      b: p.bucket,
      timezone,
    }),
  });

const ctags = (org: string) => [...financeCacheTags(org)];

/** Full data span (min/max invoice date) for the org — lets "All time" show real
 *  dates. Unscoped by period on purpose. Returns 'YYYY-MM-DD' ('' when no data). */
export function financeDataSpan(ctx: CoreCtx, tz = 'UTC') {
  return cached(
    keys.hub('fin-span', { t: ctx.tenantId, d: { tz } }),
    { ttl: '5m', swr: '1m', tags: ctags(ctx.tenantId) },
    () =>
      withOrgCore(ctx, async (tx) => {
        const [r] = (await tx.execute(sql`
          select min(issued_at at time zone ${tz})::date::text lo,
                 max(issued_at at time zone ${tz})::date::text hi
          from fin_invoices
          where org_id = current_setting('app.current_org_id', true) and not shadowed and issued_at is not null
        `)) as unknown as Array<{ lo: string | null; hi: string | null }>;
        return { min: r?.lo ?? '', max: r?.hi ?? '' };
      }),
  );
}

/** COGS = value of inventory consumed (issue-type ledger), scoped to the period by posted_at. */
export const materialsUsed = (p: Pick<Period, 'from' | 'to'>) => sql`
        select coalesce(-sum(l.value_delta::numeric),0)::float8 cogs
        from stk_ledger l join stk_entries e on e.id = l.entry_id
        where e.type = 'issue' and l.org_id = current_setting('app.current_org_id', true)
          ${p.from ? sql`and l.posted_at >= ${p.from}` : sql``}
          ${p.to ? sql`and l.posted_at < ${p.to}` : sql``}
      `;

/**
 * `kind`/`moduleStates` are optional and default to "stock effectively
 * enabled" (business-fallback kind + no toggle row) — existing 2-arg callers
 * are unaffected (S3/WP1 R6: keep business behavior identical). Pass the
 * caller's resolved org kind (`locals.orgKind`/`locals.moduleStates`) so
 * personal orgs — where stock is kind-hidden — don't pay for or report a
 * COGS figure sourced from a module they can't see.
 */
export function financeSummary(
  ctx: CoreCtx,
  p: Period,
  kind?: OrgKind | null,
  moduleStates: ModuleStates = {},
) {
  const stockEnabled = effectiveModuleEnabled(kind, moduleStates, 'stock');
  return cached(
    ck(ctx.tenantId, `summary-stock-${Number(stockEnabled)}`, p),
    { ttl: '2m', swr: '30s', tags: ctags(ctx.tenantId) },
    () =>
      withOrgCore(ctx, async (tx) => {
        const [r] = (await tx.execute(sql`
        select coalesce(sum(${effTotal()}) filter (where status is distinct from 'void'),0)::float8 net,
               coalesce(sum(subtotal) filter (where status is distinct from 'void'),0)::float8 gross,
               coalesce(sum(discount) filter (where status is distinct from 'void'),0)::float8 discount,
               count(*) filter (where status is distinct from 'void')::int invoices,
               coalesce(sum(tax::numeric) filter (where status is distinct from 'void'),0)::float8 tax,
               count(distinct coalesce(client_id::text, client_doc_number)) filter (where status is distinct from 'void')::int clients,
               count(*) filter (where status='void')::int voids,
               mode() within group (order by currency) currency
        from fin_invoices where ${periodWhere(p)}
      `)) as unknown as Array<Record<string, unknown>>;
        // Same source as the revenue chart's op-cost band. Skipped entirely when stock
        // isn't effectively enabled for this org.
        const [cg] = stockEnabled
          ? ((await tx.execute(materialsUsed(p))) as unknown as Array<{ cogs: number }>)
          : [{ cogs: 0 }];
        const net = Number(r.net),
          gross = Number(r.gross),
          discount = Number(r.discount),
          invoices = Number(r.invoices),
          voids = Number(r.voids),
          tax = Number(r.tax),
          cogs = Number(cg.cogs);
        const [nc] = (await tx.execute(sql`
        select count(*)::int n from (
          select ${clientKey()} as k, min(issued_at) first from fin_invoices
          where org_id = current_setting('app.current_org_id', true) and not shadowed
            and status is distinct from 'void'
            and (client_doc_number is not null or client_id is not null) group by ${clientKey()}
        ) f where ${p.from ? sql`f.first >= ${p.from}` : sql`true`} and ${p.to ? sql`f.first < ${p.to}` : sql`true`}
      `)) as unknown as Array<{ n: number }>;
        return {
          totalNet: net,
          ...financeSummaryMetrics({ net, gross, discount, tax, cogs, invoices, voids }),
          totalDiscount: discount,
          totalTax: tax,
          totalCogs: cogs,
          invoiceCount: invoices,
          uniqueClients: Number(r.clients),
          newClients: Number(nc.n),
          voidCount: voids,
          currency: r.currency != null ? String(r.currency) : 'PEN',
          // Field-level: set true by maskFinanceSummary when cost/margin redacted.
          sensitiveMasked: false as const,
        };
      }),
  );
}

export type FinanceSummary = Awaited<ReturnType<typeof financeSummary>>;

/**
 * Project the summary fields available to the viewer.
 */
export function maskFinanceSummary(s: FinanceSummary) {
  return {
    totalNet: s.totalNet,
    totalTax: s.totalTax,
    taxRate: s.taxRate,
    avgTicket: s.avgTicket,
    invoiceCount: s.invoiceCount,
    uniqueClients: s.uniqueClients,
    newClients: s.newClients,
    voidCount: s.voidCount,
    voidRate: s.voidRate,
    currency: s.currency,
    sensitiveMasked: true as const,
  };
}

/**
 * See `financeSummary` for the `kind`/`moduleStates` contract (S3/WP1 R6) —
 * op_cost (COGS) is forced to zero, not just omitted, when stock isn't
 * effectively enabled for this org.
 *
 * options.timezone opts into local-calendar bucketing for both revenue and
 * cost; invalid zones throw before cache/SQL access. Omit it to retain database
 * session-timezone buckets. Period bounds remain absolute instants in either
 * mode; assistant callers resolve their calendar dates via parseAssistantPeriod.
 */
export function revenueSeries(
  ctx: CoreCtx,
  p: Period,
  kind?: OrgKind | null,
  moduleStates: ModuleStates = {},
  options: { timezone?: string } = {},
) {
  const { timezone } = options;
  if (timezone !== undefined) instantParts(new Date(0), timezone);
  const issuedAt =
    timezone === undefined ? sql`issued_at` : sql`issued_at at time zone ${timezone}`;
  const postedAt =
    timezone === undefined ? sql`l.posted_at` : sql`l.posted_at at time zone ${timezone}`;
  const stockEnabled = effectiveModuleEnabled(kind, moduleStates, 'stock');
  return cached(
    ck(ctx.tenantId, `series-stock-${Number(stockEnabled)}`, p, timezone),
    { ttl: '2m', swr: '30s', tags: ctags(ctx.tenantId) },
    () =>
      withOrgCore(ctx, async (tx) => {
        // Two independent aggregates joined by bucket: invoices (by issued_at) and
        // inventory consumption cost (issue-type ledger value, by posted_at). FULL
        // JOIN so a bucket with only one of the two still appears. op_cost: issue
        // value_delta is stored negative (stock leaving) → negate to a positive cost.
        // `cost` yields no rows at all when stock isn't effectively enabled.
        const rows = (await tx.execute(sql`
        with inv as (
          select date_trunc(${p.bucket}, ${issuedAt}) b,
                 count(*) filter (where status is distinct from 'void')::int invoices,
                 coalesce(sum(${effTotal()}) filter (where status is distinct from 'void'),0)::float8 revenue,
                 coalesce(sum(discount) filter (where status is distinct from 'void'),0)::float8 discount,
                 coalesce(sum(subtotal) filter (where status is distinct from 'void'),0)::float8 gross,
                 coalesce(sum(${effTotal()}) filter (where status = 'void'),0)::float8 voided,
                 coalesce(sum(tax::numeric) filter (where status is distinct from 'void'),0)::float8 tax
          from fin_invoices where ${periodWhere(p)} and issued_at is not null
          group by 1
        ),
        cost as (
          select date_trunc(${p.bucket}, ${postedAt}) b,
                 coalesce(-sum(l.value_delta::numeric),0)::float8 op_cost
          from stk_ledger l join stk_entries e on e.id = l.entry_id
          where e.type = 'issue'
            and l.org_id = current_setting('app.current_org_id', true)
            ${p.from ? sql`and l.posted_at >= ${p.from}` : sql``}
            ${p.to ? sql`and l.posted_at < ${p.to}` : sql``}
            ${stockEnabled ? sql`` : sql`and false`}
          group by 1
        )
        select to_char(coalesce(inv.b, cost.b), 'YYYY-MM-DD') bucket,
               coalesce(inv.invoices,0)::int invoices,
               coalesce(inv.revenue,0)::float8 revenue,
               coalesce(inv.discount,0)::float8 discount,
               coalesce(inv.gross,0)::float8 gross,
               coalesce(inv.voided,0)::float8 voided,
               coalesce(inv.tax,0)::float8 tax,
               coalesce(cost.op_cost,0)::float8 op_cost
        from inv full join cost on inv.b = cost.b
        where coalesce(inv.b, cost.b) is not null
        order by 1
      `)) as unknown as Array<Record<string, unknown>>;
        return rows.map((r) => ({
          bucket: String(r.bucket),
          invoices: Number(r.invoices),
          revenue: Number(r.revenue),
          discount: Number(r.discount),
          gross: Number(r.gross),
          voided: Number(r.voided),
          tax: Number(r.tax),
          opCost: Number(r.op_cost),
        }));
      }),
  );
}

export function topProducts(
  ctx: CoreCtx,
  p: Period,
  opts: { limit?: number; quantityOnly?: boolean } = {},
) {
  const limit = opts.limit ?? 15;
  const quantityOnly = opts.quantityOnly ?? false;
  return cached(
    ck(ctx.tenantId, `products-${quantityOnly ? 'quantity-' : ''}${limit}`, p),
    { ttl: '2m', swr: '30s', tags: ctags(ctx.tenantId) },
    () =>
      withOrgCore(ctx, async (tx) => {
        const rows = (await tx.execute(sql`
        select max(ii.product_id::text) product_id, max(ii.code) code,
               coalesce(max(p.name), max(ii.description)) name,
               ${quantityOnly ? sql`0::float8` : sql`coalesce(sum(ii.total::numeric), 0)::float8`} revenue,
               coalesce(sum(ii.quantity::numeric), 0)::float8 qty,
               count(*)::int lines
        from fin_invoice_items ii
        join fin_invoices inv on inv.id = ii.invoice_id
        left join fin_products p on p.id = ii.product_id
        where ${periodWhere(p, 'inv')}
          and inv.status is distinct from 'void'
          and (ii.product_id is not null or ii.code is not null)
        group by coalesce(ii.product_id::text, ii.code)
        order by ${quantityOnly ? sql`qty` : sql`revenue`} desc
        limit ${limit}
      `)) as unknown as Array<Record<string, unknown>>;
        return rows.map((r) => ({
          productId: r.product_id != null ? String(r.product_id) : null,
          code: r.code != null ? String(r.code) : null,
          name: r.name != null ? String(r.name) : null,
          revenue: Number(r.revenue),
          qty: Number(r.qty),
          lines: Number(r.lines),
        }));
      }),
  );
}

export function topClients(ctx: CoreCtx, p: Period, opts: { limit?: number } = {}) {
  const limit = opts.limit ?? 10;
  return cached(
    ck(ctx.tenantId, `clients-${limit}`, p),
    { ttl: '2m', swr: '30s', tags: ctags(ctx.tenantId) },
    () =>
      withOrgCore(ctx, async (tx) => {
        const rows = (await tx.execute(sql`
        select ${clientKey()} doc_number,
               max(client_name) name,
               count(*)::int invoices,
               coalesce(sum(${effTotal()}), 0)::float8 revenue,
               max(issued_at) last
        from fin_invoices
        where ${periodWhere(p)}
          and status is distinct from 'void'
          and (client_doc_number is not null or client_id is not null)
        group by ${clientKey()}
        order by revenue desc
        limit ${limit}
      `)) as unknown as Array<Record<string, unknown>>;
        return rows.map((r) => ({
          docNumber: r.doc_number != null ? String(r.doc_number) : null,
          name: r.name != null ? String(r.name) : null,
          invoices: Number(r.invoices),
          revenue: Number(r.revenue),
          last: r.last != null ? String(r.last) : null,
        }));
      }),
  );
}
