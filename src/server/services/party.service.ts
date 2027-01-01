import { maskPii, omitManualInstagramFields } from '$lib/pii';
import { error } from '@sveltejs/kit';
import {
  simulatedMutationPredicate,
  simulatedRegistrationOwner,
  assertSimulatedRegistrationPartyAccess,
  assertSimulatedPartyAccess,
  assertSimulatedRecordAccess,
  requireUnscopedSimulationMutation,
} from '$server/auth/simulated-record-scope';
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { invalidateTags, tags } from '@minion-stack/cache';
import {
  canonicalSex,
  dniNameMatches,
  formatRegistryName,
  lookupDni,
  parseDob,
} from '@minion-stack/crm-sdk';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { StaleWriteError, staleGuard } from './errors';
import { tokenizedIlike } from './search-terms';
import { parties, type Party } from '$server/db/pg-party-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { recordAuditInTx } from '$server/services/activity.service';

/**
 * Party spine service. The dedup keys mirror the existing CRM↔Finance phone
 * bridge: a party is identified within an org by document number (strong) or by
 * the last-9-digits phone (Peru). ensureParty is the promotion of that
 * query-time join into a stored identity.
 *
 * NOT YET WIRED: harvest (crm-contacts.service) and SUSII sync
 * (finance-sync.service) still create their facet rows without calling
 * ensureParty, and existing rows have party_id = null. Backfill + call-site
 * wiring is the next step (see linkContactParty + a one-off backfill script).
 * ponytail: scaffold the spine first; don't rewrite two hot ingest paths until
 * the Connections panel proves the shape is right.
 */

/** Last-9-digits phone key (Peru), matching crm-finance.service's SQL PHONE9.
 *  Returns null when fewer than 8 digits remain (too short to be a real match). */
export function phone9(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length < 8) return null;
  return digits.slice(-9);
}

export interface EnsurePartyInput {
  type?: 'person' | 'company';
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  docType?: string | null;
  docNumber?: string | null;
  /** Stored demographic fact. Age is derived from this value. */
  dob?: string | null;
  /** Canonical demographic sex used by the CRM roster. */
  sex?: 'M' | 'F' | null;
  sexSource?: 'registry' | 'manual';
  /** Shared household phones are not identities in explicit create forms. */
  dedupByPhone?: boolean;
}

export class PartyIdentityConflict extends Error {}

/**
 * Find-or-create a party by its dedup keys (doc_number first, then phone9).
 * Fills in any newly-known name/email/phone on an existing match. Returns the
 * party. Run inside one withOrgCore txn so the read+write can't race a sibling.
 */
export async function ensureParty(ctx: CoreCtx, input: EnsurePartyInput): Promise<Party> {
  simulatedRegistrationOwner(ctx);
  return withOrgCore(ctx, (tx) => ensurePartyInTransaction(ctx, tx, input));
}
async function ensurePartyInTransaction(
  ctx: CoreCtx,
  tx: CoreTx,
  input: EnsurePartyInput,
): Promise<Party> {
  simulatedRegistrationOwner(ctx);
  const p9 = phone9(input.phone);
  const doc = input.docNumber?.trim() || null;
  // Strong key first (document), then phone. A party with neither key is still
  // creatable (e.g. name-only walk-in) but won't dedup — acceptable.
  let existing: Party | undefined;
  if (doc) {
    [existing] = await tx
      .select()
      .from(parties)
      .where(and(eq(parties.orgId, ctx.tenantId), eq(parties.docNumber, doc)))
      .limit(1);
  }
  if (!existing && p9 && input.dedupByPhone !== false) {
    [existing] = await tx
      .select()
      .from(parties)
      .where(and(eq(parties.orgId, ctx.tenantId), eq(parties.phone9, p9)))
      .limit(1);
  }

  if (existing) {
    await assertSimulatedRegistrationPartyAccess(tx, ctx, existing.id);
    if (
      doc &&
      existing.docType &&
      input.docType &&
      existing.docType.toUpperCase() !== input.docType.toUpperCase()
    ) {
      throw new PartyIdentityConflict('document number already belongs to another document type');
    }
    // Backfill any field we now know but didn't before. COALESCE keeps the
    // existing value when the incoming one is null.
    const [updated] = await tx
      .update(parties)
      .set({
        name: sql`coalesce(${parties.name}, ${input.name ?? null})`,
        email: sql`coalesce(${parties.email}, ${input.email ?? null})`,
        phone9: sql`coalesce(${parties.phone9}, ${p9})`,
        docType: sql`coalesce(${parties.docType}, ${input.docType ?? null})`,
        docNumber: sql`coalesce(${parties.docNumber}, ${doc})`,
        dob: sql`coalesce(${parties.dob}, ${input.dob ?? null}::date)`,
        metadata: input.sex
          ? input.sexSource === 'registry'
            ? sql`jsonb_set(coalesce(${parties.metadata}, '{}'::jsonb), '{dni_registry}', coalesce(${parties.metadata}->'dni_registry', '{}'::jsonb) || jsonb_build_object('sex', coalesce(nullif(${parties.metadata}->'dni_registry'->>'sex', ''), ${input.sex})), true)`
            : sql`jsonb_set(coalesce(${parties.metadata}, '{}'::jsonb), '{profile}', coalesce(${parties.metadata}->'profile', '{}'::jsonb) || jsonb_build_object('sex', coalesce(nullif(${parties.metadata}->'profile'->>'sex', ''), ${input.sex})), true)`
          : parties.metadata,
        updatedAt: sql`now()`,
      })
      .where(and(eq(parties.id, existing.id), eq(parties.orgId, ctx.tenantId)))
      .returning();
    return updated;
  }

  const [created] = await tx
    .insert(parties)
    .values({
      orgId: ctx.tenantId,
      type: input.type ?? 'person',
      name: input.name ?? null,
      phone9: p9,
      email: input.email ?? null,
      docType: input.docType ?? null,
      docNumber: doc,
      dob: input.dob ?? null,
      metadata: input.sex
        ? input.sexSource === 'registry'
          ? { dni_registry: { sex: input.sex } }
          : { profile: { sex: input.sex } }
        : {},
    })
    .returning();
  return created;
}

/** Existing CRM facet for a party, if one has already been created. */
export async function contactIdForParty(
  ctx: CoreCtx,
  partyId: string,
  ownerId?: string,
): Promise<string | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({ id: crmContacts.id })
      .from(crmContacts)
      .where(
        and(
          eq(crmContacts.orgId, ctx.tenantId),
          eq(crmContacts.partyId, partyId),
          isNull(crmContacts.deletedAt),
          ...(ownerId ? [eq(crmContacts.ownerId, ownerId)] : []),
        ),
      )
      .limit(1);
    return row?.id ?? null;
  });
}

/** Idempotently create the manual CRM facet for a party. The party row lock
 * serializes concurrent quick-add retries before the existence check. */
export async function ensureContactFacetForParty(
  ctx: CoreCtx,
  partyId: string,
  data: { displayName: string | null; customFields: Record<string, unknown> },
  options: { canWriteSensitiveFields: boolean },
): Promise<string> {
  const ownerId = simulatedRegistrationOwner(ctx);
  return withOrgCore(ctx, async (tx) => {
    const [locked] = await tx
      .select({ id: parties.id })
      .from(parties)
      .where(and(eq(parties.id, partyId), eq(parties.orgId, ctx.tenantId)))
      .for('update');
    if (!locked) throw new Error('party not found');
    const [existing] = await tx
      .select({ id: crmContacts.id, ownerId: crmContacts.ownerId })
      .from(crmContacts)
      .where(
        and(
          eq(crmContacts.orgId, ctx.tenantId),
          eq(crmContacts.partyId, partyId),
          isNull(crmContacts.deletedAt),
        ),
      )
      .limit(1);
    if (existing) {
      if (ownerId && existing.ownerId !== ownerId) throw error(404, 'Contact not found');
      return existing.id;
    }
    const [created] = await tx
      .insert(crmContacts)
      .values({
        orgId: ctx.tenantId,
        partyId,
        source: 'manual',
        ...data,
        customFields: options.canWriteSensitiveFields
          ? data.customFields
          : omitManualInstagramFields(data.customFields),
        ownerId,
      })
      .returning({ id: crmContacts.id });
    await recordAuditInTx(tx, ctx, {
      refType: 'crm_contact',
      refId: created.id,
      op: 'create',
      changes: [{ field: 'displayName', label: 'Name', old: null, new: data.displayName }],
      actor: { id: ctx.profileId ?? null, name: null },
    });
    return created.id;
  });
}

// last-9-digits phone match (Peru). The cross-module BRIDGE (not the identity).
// Mirrors crm-finance.service's PHONE9 and the JS phone9() above.
const P9 = (col: string) => sql.raw(`right(regexp_replace(coalesce(${col},''),'\\D','','g'), 9)`);
// A document is a usable identity key only if it's a real DNI/RUC. Placeholder
// values — all-same-digit (e.g. '00000000') or too short (<8) — are NOT keys:
// SUSII defaults a missing DNI to '00000000', and keying on it collapsed every
// such payer into ONE party (229-invoice "Zoe Guillen" aggregate). Treat those
// as null so they fall through to phone, then to a per-record standalone party.
const cleanDoc = (col: string) =>
  sql.raw(
    `(case when nullif(trim(${col}),'') ~ '^(.)\\1*$' or length(nullif(trim(${col}),'')) < 8 then null else nullif(trim(${col}),'') end)`,
  );
// DNI/RUC pulled from a crm_contact's custom_fields (imported patients carry it).
// Canonical key is lowercase 'dni' (crm-cleanup); tolerate the 'DNI' variant.
const CRM_DOC = cleanDoc(`coalesce(c.custom_fields->>'dni', c.custom_fields->>'DNI')`);
const FIN_DOC = cleanDoc('fc.doc_number');

/**
 * Idempotent, set-based party reconcile for one org. THE engine behind both
 * ingest wiring and backfill.
 *
 * Identity model (doc-primary, phone-fallback): doc_number (DNI/RUC) is the
 * PERMANENT unique key, so parties are first minted/merged by document — from
 * fin_clients.doc_number AND crm_contacts.custom_fields->>'dni'. Records with no
 * document fall back to phone9 (only if that phone isn't already owned by a
 * doc-party). Facets then link doc-first, phone-second.
 *
 * ponytail ceiling: phone-fallback can mis-link a family member who shares a
 * doc-holder's number and has no doc of their own — the SAME risk the legacy
 * phone bridge already carries; doc-keyed records are strictly more correct.
 * Full entity-resolution (union-find across all shared keys) is the upgrade
 * path. Re-run safe (only fills nulls / re-points changed links).
 */
export async function reconcileParties(ctx: CoreCtx): Promise<void> {
  requireUnscopedSimulationMutation(ctx, 'crm', 'edit');
  await withOrgCore(ctx, async (tx) => {
    const org = sql`current_setting('app.current_org_id', true)`;

    // 1a. Doc-keyed parties from finance (doc = the permanent identity).
    await tx.execute(sql`
      insert into parties (org_id, type, name, phone9, email, doc_type, doc_number)
      select ${org}, 'person', max(fc.name),
             (array_remove(array_agg(${P9('fc.phone')}) filter (where length(${P9('fc.phone')}) >= 8), null))[1],
             max(fc.email), max(fc.doc_type), ${FIN_DOC}
      from fin_clients fc
      where fc.org_id = ${org} and ${FIN_DOC} is not null
      group by ${FIN_DOC}
      on conflict (org_id, doc_number) where doc_number is not null do update set
        name = coalesce(parties.name, excluded.name),
        email = coalesce(parties.email, excluded.email),
        phone9 = coalesce(parties.phone9, excluded.phone9),
        doc_type = coalesce(parties.doc_type, excluded.doc_type),
        updated_at = now()
    `);

    // 1b. Doc-keyed parties from CRM contacts carrying a DNI in custom_fields.
    await tx.execute(sql`
      insert into parties (org_id, type, name, phone9, doc_type, doc_number)
      select ${org}, 'person', max(c.display_name),
             (array_remove(array_agg(${P9('ci.external_id')}) filter (where ci.channel = 'whatsapp' and length(${P9('ci.external_id')}) >= 8), null))[1],
             'DNI', ${CRM_DOC}
      from crm_contacts c
      left join crm_contact_identities ci on ci.contact_id = c.id
      where c.org_id = ${org} and ${CRM_DOC} is not null
      group by ${CRM_DOC}
      on conflict (org_id, doc_number) where doc_number is not null do update set
        name = coalesce(parties.name, excluded.name),
        phone9 = coalesce(parties.phone9, excluded.phone9),
        updated_at = now()
    `);

    // 2. Phone-keyed parties for doc-less records whose phone isn't already a
    //    party's phone. No phone9 unique → guard with NOT EXISTS for idempotency.
    await tx.execute(sql`
      insert into parties (org_id, type, name, phone9)
      select ${org}, 'person', max(name), p9 from (
        select ${P9('ci.external_id')} p9, c.display_name name
        from crm_contact_identities ci join crm_contacts c on c.id = ci.contact_id
        where ci.org_id = ${org} and ci.channel = 'whatsapp'
          and length(${P9('ci.external_id')}) >= 8 and ${CRM_DOC} is null
        union all
        select ${P9('fc.phone')}, fc.name from fin_clients fc
        where fc.org_id = ${org} and length(${P9('fc.phone')}) >= 8 and ${FIN_DOC} is null
      ) s
      where not exists (select 1 from parties p where p.org_id = ${org} and p.phone9 = s.p9)
      group by p9
    `);

    // 3. Link facets — document first, phone fallback for the still-unlinked.
    await tx.execute(sql`
      update fin_clients fc set party_id = p.id from parties p
      where fc.org_id = ${org} and p.org_id = ${org}
        and p.doc_number is not null and p.doc_number = ${FIN_DOC}
        and fc.party_id is distinct from p.id
    `);
    await tx.execute(sql`
      update fin_clients fc set party_id = p.id from parties p
      where fc.org_id = ${org} and p.org_id = ${org} and fc.party_id is null
        and length(${P9('fc.phone')}) >= 8 and p.phone9 = ${P9('fc.phone')}
    `);
    await tx.execute(sql`
      update crm_contacts c set party_id = p.id, updated_at = now() from parties p
      where c.org_id = ${org} and p.org_id = ${org}
        and p.doc_number is not null and p.doc_number = ${CRM_DOC}
        and c.party_id is distinct from p.id
    `);
    await tx.execute(sql`
      update crm_contacts c set party_id = p.id, updated_at = now()
      from parties p, crm_contact_identities ci
      where c.org_id = ${org} and ci.contact_id = c.id and ci.channel = 'whatsapp'
        and p.org_id = ${org} and length(${P9('ci.external_id')}) >= 8
        and p.phone9 = ${P9('ci.external_id')} and c.party_id is null
    `);
    await tx.execute(sql`
      update sched_bookings b set party_id = p.id, updated_at = now() from parties p
      where b.org_id = ${org} and p.org_id = ${org}
        and length(${P9('b.attendee_phone')}) >= 8 and p.phone9 = ${P9('b.attendee_phone')}
        and b.party_id is distinct from p.id
    `);

    // 3.5. Standalone party per fin_client that's STILL unlinked (no usable doc
    //      AND no phone — e.g. a placeholder-DNI walk-in). Each gets its OWN
    //      party so they stay distinct customers instead of collapsing together.
    //      Seeds phone9 when present so step 2 won't later mint a duplicate
    //      phone-party. Correlates new party → source fin_client via metadata.
    //      Idempotent: only fires for party_id IS NULL.
    await tx.execute(sql`
      with seed as (
        insert into parties (org_id, type, name, phone9, doc_type, metadata)
        select ${org}, 'person', fc.name,
               case when length(${P9('fc.phone')}) >= 8 then ${P9('fc.phone')} else null end,
               fc.doc_type,
               jsonb_build_object('seed_fin_client', fc.id)
        from fin_clients fc
        where fc.org_id = ${org} and fc.party_id is null
        returning id, (metadata->>'seed_fin_client')::uuid as fc_id
      )
      update fin_clients fc set party_id = seed.id
      from seed where fc.id = seed.fc_id and fc.org_id = ${org}
    `);

    // 4. Mint a CRM contact for every PAYER (a party with a fin_client facet) that
    //    has none yet — so all payers are tracked in the CRM and their invoices
    //    attribute to revenue via the party spine (crm-finance.service). Without
    //    this, finance-only payers (never messaged on WhatsApp) had a party but no
    //    contact, so ~60% of finance revenue sat outside the CRM. Idempotent
    //    (NOT EXISTS guard). Official billing name, casing normalized; DNI + phone
    //    carried into custom_fields so the contact carries basic identity.
    await tx.execute(sql`
      insert into crm_contacts (org_id, display_name, party_id, source, custom_fields)
      select ${org}, initcap(coalesce(max(fc.name), p.name)), p.id, 'finance',
             jsonb_strip_nulls(jsonb_build_object('dni', p.doc_number, 'phone', max(fc.phone)))
      from parties p
      join fin_clients fc on fc.org_id = ${org} and fc.party_id = p.id
      where p.org_id = ${org}
        and not exists (
          select 1 from crm_contacts c where c.org_id = ${org} and c.party_id = p.id
        )
      group by p.id, p.name, p.doc_number
    `);
  });
}

export async function getParty(ctx: CoreCtx, id: string): Promise<Party | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(parties)
      .where(and(eq(parties.id, id), eq(parties.orgId, ctx.tenantId)))
      .limit(1);
    return row ?? null;
  });
}

export type PartySearchRow = {
  id: string;
  name: string | null;
  type: string;
  email: string | null;
  docNumber: string | null;
  phone9: string | null;
  dniVerified: boolean;
};

/** Read projection only; registration and supplier internals retain their own authority. */
export interface PartyReadScope {
  ownerId?: string;
  maskSensitive?: boolean;
  /** A real customer/supplier consumer may read parties without a live CRM facet. */
  allowUnlinked?: boolean;
}
function partyReadPredicate(ctx: CoreCtx, scope: PartyReadScope) {
  if (!scope.ownerId) return undefined;
  const owned = sql`exists(select 1 from crm_contacts contact where contact.org_id=${ctx.tenantId}
    and contact.party_id=${parties.id} and contact.deleted_at is null and contact.owner_id=${scope.ownerId}::uuid)`;
  return scope.allowUnlinked
    ? sql`(${owned} or not exists(select 1 from crm_contacts contact where contact.org_id=${ctx.tenantId}
        and contact.party_id=${parties.id} and contact.deleted_at is null))`
    : owned;
}
function projectPartyFields<T extends PartySearchRow>(row: T, scope: PartyReadScope): T {
  return scope.maskSensitive
    ? {
        ...row,
        phone9: row.phone9 == null ? null : maskPii(row.phone9),
        email: row.email == null ? null : maskPii(row.email),
        docNumber: row.docNumber == null ? null : maskPii(row.docNumber),
      }
    : row;
}
/** Movement-label batch (spec 125): id + basic name only, inside the caller's snapshot tx.
 *  Same owner/allowUnlinked predicate as getPartyForRead; name is not PII-masked. At most 50 ids. */
export async function listPartyLabelsForReadInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  ids: string[],
  scope: PartyReadScope = {},
): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids)].slice(0, 50);
  if (!unique.length) return new Map();
  const rows = await tx
    .select({ id: parties.id, name: parties.name })
    .from(parties)
    .where(
      and(
        eq(parties.orgId, ctx.tenantId),
        inArray(parties.id, unique),
        partyReadPredicate(ctx, scope),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.name]));
}
/** Picker API projection: registry metadata and hidden foreign facets never enter its result. */
export async function getPartyForRead(
  ctx: CoreCtx,
  id: string,
  scope: PartyReadScope = {},
): Promise<(PartySearchRow & Pick<Party, 'updatedAt'>) | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({
        id: parties.id,
        name: parties.name,
        type: parties.type,
        email: parties.email,
        docNumber: parties.docNumber,
        phone9: parties.phone9,
        dniVerified: parties.dniVerified,
        updatedAt: parties.updatedAt,
      })
      .from(parties)
      .where(
        and(eq(parties.id, id), eq(parties.orgId, ctx.tenantId), partyReadPredicate(ctx, scope)),
      )
      .limit(1);
    return row ? projectPartyFields(row, scope) : null;
  });
}

/**
 * Typeahead search across the party spine (name / email / doc / phone), org-scoped.
 * `doc` matches DNI and RUC numbers alike (a typed 11-digit RUC finds the company).
 * `types` narrows by nature (e.g. ['person','company'] for a customer picker,
 * ['person','agent'] for an assignee/lead picker). `verifiedOnly` (legacy
 * `verified=1`) hard-filters to `dni_verified=true` with no fallback — kept
 * as-is for existing callers (`PartyPicker`'s empty-query view).
 *
 * `verified: 'only'` is the same hard filter, but falls back to the plain
 * (unfiltered) list when it matches zero rows, so a fresh org with no
 * verified clients yet still sees its roster on the initial empty-query load.
 * `verified: 'first'` doesn't filter — it ranks: verified persons first, then
 * persons with a document number, then everyone else; name asc within a tier.
 * Capped — this powers a picker, not a report.
 */
export async function searchParties(
  ctx: CoreCtx,
  q: string,
  opts: {
    types?: string[];
    limit?: number;
    verifiedOnly?: boolean;
    verified?: 'only' | 'first';
    /** Only parties holding this document shape: DNI = 8 digits, RUC = 11.
     *  Stock entries pick suppliers/customers by RUC, so the picker sees only
     *  RUC holders there. */
    doc?: 'dni' | 'ruc';
  } & PartyReadScope = {},
): Promise<PartySearchRow[]> {
  const term = q.trim();
  const limit = Math.min(opts.limit ?? 20, 50);
  const baseConds = [eq(parties.orgId, ctx.tenantId)];
  if (opts.types?.length) baseConds.push(inArray(parties.type, opts.types));
  const owner = partyReadPredicate(ctx, opts);
  if (owner) baseConds.push(owner);
  if (opts.doc && !opts.maskSensitive)
    baseConds.push(
      opts.doc === 'ruc'
        ? sql`${parties.docNumber} ~ '^[0-9]{11}$'`
        : sql`${parties.docNumber} ~ '^[0-9]{8}$'`,
    );
  if (term) {
    const cond = tokenizedIlike(
      opts.maskSensitive
        ? [parties.name]
        : [parties.name, parties.email, parties.docNumber, parties.phone9],
      term,
    );
    if (cond) baseConds.push(cond);
  }
  const orderBy =
    opts.verified === 'first'
      ? [
          desc(parties.dniVerified),
          ...(!opts.maskSensitive ? [sql`${parties.docNumber} is null`] : []),
          asc(parties.name),
        ]
      : [asc(parties.name)];
  const select = (tx: CoreTx, conds: (typeof baseConds)[number][]) =>
    tx
      .select({
        id: parties.id,
        name: parties.name,
        type: parties.type,
        email: parties.email,
        docNumber: parties.docNumber,
        phone9: parties.phone9,
        dniVerified: parties.dniVerified,
      })
      .from(parties)
      .where(and(...conds))
      .orderBy(...orderBy)
      .limit(limit);
  return withOrgCore(ctx, async (tx) => {
    const verifiedFilter = opts.verifiedOnly || opts.verified === 'only';
    const conds = verifiedFilter ? [...baseConds, eq(parties.dniVerified, true)] : baseConds;
    const rows = await select(tx, conds);
    const visible =
      opts.verified === 'only' && rows.length === 0 ? await select(tx, baseConds) : rows;
    return visible.map((row) => projectPartyFields(row, opts));
  });
}

/** Point a CRM contact at a party (the contact's "billing/identity" spine). */
export async function linkContactParty(
  ctx: CoreCtx,
  contactId: string,
  partyId: string,
): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    await assertSimulatedRecordAccess(tx, ctx, 'crm', contactId, 'edit');
    await assertSimulatedPartyAccess(tx, ctx, partyId);
    await tx
      .update(crmContacts)
      .set({ partyId, updatedAt: sql`now()` })
      .where(and(eq(crmContacts.id, contactId), eq(crmContacts.orgId, ctx.tenantId)));
  });
}

/** Resolve (or create) the party for a CRM contact, then link it. Convenience
 *  for the harvest/UI path: a contact's WhatsApp number is its phone key. */
export async function ensurePartyForContact(
  ctx: CoreCtx,
  contactId: string,
  input: EnsurePartyInput,
): Promise<Party> {
  return withOrgCore(ctx, async (tx) => {
    await assertSimulatedRecordAccess(tx, ctx, 'crm', contactId, 'edit');
    const party = await ensurePartyInTransaction(ctx, tx, input);
    await tx
      .update(crmContacts)
      .set({ partyId: party.id, updatedAt: sql`now()` })
      .where(
        and(
          eq(crmContacts.id, contactId),
          eq(crmContacts.orgId, ctx.tenantId),
          simulatedMutationPredicate(ctx, 'crm', 'edit', crmContacts.ownerId),
        ),
      );
    return party;
  });
}

/**
 * Set a party's phone from the till (POS customer card) or the CRM.
 *
 * The parties spine stores the LAST-9-DIGITS key only, so this is the same
 * normalization `ensureParty` applies — a number typed at the counter and one
 * harvested from WhatsApp must land on the same value or the dedup keys drift.
 *
 * Unlike `ensureParty`'s coalesce-backfill, this OVERWRITES: it is an explicit
 * user edit, not an inferred fill. Returns the stored phone9, or null when no
 * party in this org has that id (the caller answers 404 — no existence leak)
 * or when the number is too short to be a key.
 */
export async function setPartyPhone(
  ctx: CoreCtx,
  partyId: string,
  rawPhone: string,
  expectedUpdatedAt?: Date,
): Promise<{ phone9: string; updatedAt: Date } | null> {
  const p9 = phone9(rawPhone);
  if (!p9) return null;
  const stored = await withOrgCore(ctx, async (tx) => {
    await assertSimulatedPartyAccess(tx, ctx, partyId);
    const rows = await tx
      .update(parties)
      .set({ phone9: p9, updatedAt: new Date() })
      .where(
        and(
          eq(parties.id, partyId),
          eq(parties.orgId, ctx.tenantId),
          staleGuard(parties.updatedAt, expectedUpdatedAt),
        ),
      )
      .returning({ phone9: parties.phone9, updatedAt: parties.updatedAt });
    if (!rows[0] && expectedUpdatedAt) await throwIfStale(tx, ctx.tenantId, partyId);
    return rows[0] && rows[0].phone9
      ? { phone9: rows[0].phone9, updatedAt: rows[0].updatedAt }
      : null;
  });
  // The customers roster caches the party phone — bust so the edit shows.
  if (stored) await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
  return stored;
}

/** 0 rows under a stale guard: the party exists ⇒ the caller's token was stale. */
async function throwIfStale(tx: CoreTx, orgId: string, partyId: string): Promise<void> {
  const [current] = await tx
    .select()
    .from(parties)
    .where(and(eq(parties.id, partyId), eq(parties.orgId, orgId)))
    .limit(1);
  if (current) throw new StaleWriteError(current);
}

export type SetPartyDocumentResult =
  | { ok: true; docNumber: string; docType: 'DNI' | 'RUC'; updatedAt: Date }
  | { ok: false; reason: 'invalid' | 'taken' | 'not_found' };

/**
 * Set a party's identity document from the till (POS customer card).
 *
 * A client on file with no DNI/RUC blocks every ticket in an org that requires
 * one (`pos_settings.requirements.identityDocument`), and the cashier had no
 * way to fix it short of the CRM. Same shape as `setPartyPhone`: an explicit
 * user edit that OVERWRITES, on the CRM's one party-edit route.
 *
 * Only an 8-digit DNI or an 11-digit RUC is a document (`classifyIdentityDoc`);
 * `doc_number` is `ensureParty`'s dedup key, so a number another party in the
 * org already carries is refused rather than silently minting a duplicate
 * (merging parties is a CRM job, not a till job). The registry verdict is
 * reset: `dni_verified` false and `metadata.dni_validation` cleared, so the
 * existing validation tick claims the new DNI on its next pass — nothing here
 * calls the metered registry itself.
 */
export async function setPartyDocument(
  ctx: CoreCtx,
  partyId: string,
  rawDoc: string,
  expectedUpdatedAt?: Date,
): Promise<SetPartyDocumentResult> {
  const digits = rawDoc.replace(/\D/g, '');
  const docType = digits.length === 8 ? 'DNI' : digits.length === 11 ? 'RUC' : null;
  if (!docType) return { ok: false, reason: 'invalid' };
  const result = await withOrgCore(ctx, async (tx): Promise<SetPartyDocumentResult> => {
    await assertSimulatedPartyAccess(tx, ctx, partyId);
    const [holder] = await tx
      .select({ id: parties.id })
      .from(parties)
      .where(and(eq(parties.orgId, ctx.tenantId), eq(parties.docNumber, digits)))
      .limit(1);
    if (holder && holder.id !== partyId) return { ok: false, reason: 'taken' };
    const rows = await tx
      .update(parties)
      .set({
        docNumber: digits,
        docType,
        dniVerified: false,
        metadata: sql`metadata - 'dni_validation'`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(parties.id, partyId),
          eq(parties.orgId, ctx.tenantId),
          staleGuard(parties.updatedAt, expectedUpdatedAt),
        ),
      )
      .returning({ updatedAt: parties.updatedAt });
    if (!rows[0] && expectedUpdatedAt) await throwIfStale(tx, ctx.tenantId, partyId);
    return rows[0]
      ? { ok: true, docNumber: digits, docType, updatedAt: rows[0].updatedAt }
      : { ok: false, reason: 'not_found' };
  });
  // The customers roster overlays parties.doc_number — bust so the edit shows.
  if (result.ok) await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
  return result;
}

/**
 * Set a party's date of birth from a registry match the user applied on the
 * contact page. `dob` is the stored fact (age derives from it); the field is
 * never typed by hand, so the only values that reach here are ISO dates the
 * registry lookup itself returned. Rejects a malformed or future date.
 */
export async function setPartyDob(
  ctx: CoreCtx,
  partyId: string,
  dob: string,
): Promise<'ok' | 'invalid' | 'not_found'> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return 'invalid';
  const d = new Date(`${dob}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dob) return 'invalid';
  if (d.getTime() > Date.now()) return 'invalid';
  const rows = await withOrgCore(ctx, async (tx) => {
    await assertSimulatedPartyAccess(tx, ctx, partyId);
    return tx
      .update(parties)
      .set({ dob, updatedAt: new Date() })
      .where(and(eq(parties.id, partyId), eq(parties.orgId, ctx.tenantId)))
      .returning({ id: parties.id });
  });
  if (!rows.length) return 'not_found';
  await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
  return 'ok';
}

// ── DNI identity validation (PERUDEVS) ────────────────────────────────────────

/**
 * Manual override for the CRM customers-table verified checkmark.
 * Records manual:true in metadata.dni_validation so the tick never re-queries
 * a hand-set row. Returns false when the party doesn't exist in this org — or,
 * when turning verification ON, when it carries no 8-digit DNI to verify.
 */
export async function setPartyDniVerified(
  ctx: CoreCtx,
  partyId: string,
  verified: boolean,
): Promise<boolean> {
  const updated = await withOrgCore(ctx, async (tx) => {
    await assertSimulatedPartyAccess(tx, ctx, partyId);
    const rows = await tx
      .update(parties)
      .set({
        dniVerified: verified,
        metadata: sql`metadata || jsonb_build_object('dni_validation',
          coalesce(metadata->'dni_validation', '{}'::jsonb) ||
          jsonb_build_object('status', ${verified ? 'verified' : 'mismatch'}::text, 'manual', true))`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(parties.id, partyId),
          eq(parties.orgId, ctx.tenantId),
          // "Verified" MEANS "this document was checked against the registry", so
          // it is meaningless without a document. Turning it ON requires an
          // 8-digit DNI; turning it OFF is always allowed. Without this the
          // manual toggle can mint a verified party with no doc_number — exactly
          // the "verified but no DNI" rows that made the roster contradict itself.
          ...(verified ? [sql`${parties.docNumber} ~ '^[0-9]{8}$'`] : []),
        ),
      )
      .returning({ id: parties.id });
    return rows.length > 0;
  });
  // The customers roster caches dni_verified — bust so the toggle shows instantly.
  if (updated) await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
  return updated;
}

/**
 * Validate pending 8-digit DNIs against the PERUDEVS registry (the ongoing
 * mechanism behind /api/crm/dni-validation/tick; the historical bulk was
 * backfilled 2026-07-15). verified → dni_verified=true + dob (age derives from
 * dob); mismatch/not_found/error are recorded in metadata.dni_validation so a
 * row is attempted once. Only parties whose doc_number is EXACTLY 8 digits are
 * ever claimed — anything else is not a DNI and would waste an API call.
 */
export async function validatePendingDnis(
  ctx: CoreCtx,
  apiKey: string,
  limit = 25,
): Promise<{
  claimed: number;
  verified: number;
  mismatch: number;
  not_found: number;
  error: number;
}> {
  requireUnscopedSimulationMutation(ctx, 'crm', 'edit');
  const claim = crypto.randomUUID();
  const claimed = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      update parties set
        metadata = metadata || jsonb_build_object('dni_validation',
          jsonb_build_object('status', 'processing', 'claim', ${claim}::text)),
        updated_at = now()
      where id in (
        select id from parties
        where org_id = ${ctx.tenantId} and type = 'person'
          and doc_number ~ '^[0-9]{8}$'
          and dni_verified = false
          -- unattempted, OR stranded in 'processing' by a worker that died
          -- mid-batch >5min ago (reclaim so a crash never permanently parks a row)
          and (metadata->'dni_validation' is null
               or (metadata->'dni_validation'->>'status' = 'processing'
                   and updated_at < now() - interval '5 minutes'))
        limit ${limit}
        for update skip locked)
      returning id, name, doc_number`),
  )) as unknown as { id: string; name: string | null; doc_number: string }[];

  const counts = { verified: 0, mismatch: 0, not_found: 0, error: 0 };
  for (const row of claimed) {
    const result = await lookupDni(row.doc_number, apiKey);
    let status: keyof typeof counts;
    let dob: string | null = null;
    if (result.status === 'error') {
      status = 'error';
    } else if (result.status === 'not_found') {
      status = 'not_found';
    } else if (dniNameMatches(row.name ?? '', result.person)) {
      status = 'verified';
      dob = parseDob(result.person.fecha_nacimiento);
    } else {
      status = 'mismatch';
    }
    const applied = await withOrgCore(ctx, async (tx) => {
      const rows = await tx.execute(sql`
        update parties set
          dni_verified = ${status === 'verified'},
          dob = coalesce(dob, ${dob}::date),
          metadata = metadata || jsonb_build_object('dni_validation',
            jsonb_build_object('status', ${status}::text, 'checked_at', now(), 'api', 'perudevs')),
          updated_at = now()
        where id = ${row.id} and org_id = ${ctx.tenantId} and doc_number = ${row.doc_number}
          and metadata->'dni_validation'->>'status' = 'processing'
          and metadata->'dni_validation'->>'claim' = ${claim}
        returning id`);
      if (!rows.length) return false;
      if (status === 'verified' && result.status === 'found')
        await applyRegistryEnrichmentInTx(tx, ctx, row.id, result.person);
      return true;
    });
    if (applied) counts[status] += 1;
  }
  if (Object.values(counts).some((count) => count > 0))
    await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
  return { claimed: claimed.length, ...counts };
}

/**
 * Write registry identity data onto a verified party AND its linked CRM
 * contact(s): overwrite the canonical name with the registry parts, and stash
 * the raw payload (incl. genero M/F → sex, verification code) in
 * metadata.dni_registry — the audit trail + the source the list reads sex from,
 * and it lets a re-run skip a second API call. Name is coalesced so an empty
 * registry name never blanks an existing one. Sex stays canonical M/F in the DB;
 * localization to Hombre/Mujer happens in the UI.
 */
async function applyRegistryEnrichmentInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  partyId: string,
  person: {
    nombres: string;
    apellido_paterno: string;
    apellido_materno: string;
    nombre_completo: string;
    genero: string;
    codigo_verificacion: string;
  },
  guard: SQL = sql`true`,
): Promise<boolean> {
  const name = formatRegistryName(person);
  const registry = {
    nombres: person.nombres,
    apellido_paterno: person.apellido_paterno,
    apellido_materno: person.apellido_materno,
    nombre_completo: person.nombre_completo,
    sex: canonicalSex(person.genero),
    codigo_verificacion: person.codigo_verificacion,
    captured_at: new Date().toISOString(),
  };
  const registryJson = JSON.stringify(registry);
  const updated = await tx.execute(sql`
      update parties set
        name = coalesce(${name}, name),
        metadata = metadata || jsonb_build_object('dni_registry', ${registryJson}::jsonb),
        updated_at = now()
      where id = ${partyId} and org_id = ${ctx.tenantId} and ${guard}
      returning id`);
  if (!updated.length) return false;
  // The CRM customers table renders display_name, so the name overwrite must
  // land there too, not only on the spine. Sex is read live from the party's
  // dni_registry (canonical M/F, localized in the UI) — not written to the
  // legacy Spanish custom_fields.sexo.
  await tx.execute(sql`
    update crm_contacts set
      display_name = coalesce(${name}, display_name),
      updated_at = now()
    where party_id = ${partyId} and org_id = ${ctx.tenantId} and deleted_at is null`);
  return true;
}

/**
 * SUNAT confirmed this RUC (server-side, at create): flag the party verified
 * (`dni_verified` is the roster's generic "identity confirmed" flag — the
 * manual toggle stays DNI-only) and keep the registry payload as the audit
 * trail. Name is coalesced so an empty registry name never blanks one.
 */
export async function applyRucRegistry(
  ctx: CoreCtx,
  partyId: string,
  company: {
    ruc: string;
    legalName: string;
    tradeName: string | null;
    companyType: string | null;
    address: string | null;
    active: boolean;
  },
  registration = false,
): Promise<void> {
  const registryJson = JSON.stringify({ ...company, captured_at: new Date().toISOString() });
  const name = company.legalName.trim() || null;
  await withOrgCore(ctx, async (tx) => {
    if (registration) await assertSimulatedRegistrationPartyAccess(tx, ctx, partyId);
    else await assertSimulatedPartyAccess(tx, ctx, partyId);
    await tx.execute(sql`
      update parties set
        dni_verified = true,
        name = coalesce(${name}, name),
        metadata = metadata || jsonb_build_object('ruc_registry', ${registryJson}::jsonb),
        updated_at = now()
      where id = ${partyId} and org_id = ${ctx.tenantId}`);
    await tx.execute(sql`
      update crm_contacts set
        display_name = coalesce(${name}, display_name),
        updated_at = now()
      where party_id = ${partyId} and org_id = ${ctx.tenantId} and deleted_at is null`);
  });
  await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
}

/**
 * Re-query the registry for already-verified parties that predate identity
 * enrichment (metadata.dni_registry absent) and fill in name/sex/payload.
 * One-shot backfill companion to validatePendingDnis; safe to re-run.
 */
export async function reenrichVerifiedDnis(
  ctx: CoreCtx,
  apiKey: string,
  limit = 25,
): Promise<{ scanned: number; enriched: number; gone: number; error: number }> {
  requireUnscopedSimulationMutation(ctx, 'crm', 'edit');
  const rows = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      select id, doc_number, updated_at::text from parties
      where org_id = ${ctx.tenantId} and type = 'person'
        and dni_verified = true
        and doc_number ~ '^[0-9]{8}$'
        and metadata->'dni_registry' is null
      limit ${limit}`),
  )) as unknown as { id: string; doc_number: string; updated_at: string }[];

  let enriched = 0;
  let gone = 0;
  let error = 0;
  for (const row of rows) {
    const result = await lookupDni(row.doc_number, apiKey);
    if (result.status === 'found') {
      const applied = await withOrgCore(ctx, (tx) =>
        applyRegistryEnrichmentInTx(
          tx,
          ctx,
          row.id,
          result.person,
          sql`
          doc_number = ${row.doc_number} and dni_verified
          and updated_at = ${row.updated_at}::timestamptz
          and metadata->'dni_registry' is null
        `,
        ),
      );
      if (applied) enriched += 1;
    } else if (result.status === 'not_found') {
      gone += 1; // verified earlier but registry no longer returns it — leave as-is
    } else {
      error += 1;
    }
  }
  if (enriched > 0) await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'crm')]);
  return { scanned: rows.length, enriched, gone, error };
}
