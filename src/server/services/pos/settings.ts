import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { EmissionDocType } from '$server/finance/emission';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { posSettings } from '$server/db/pg-pos-schema';
import {
  REQUIREMENT_KINDS as REQ_KINDS,
  isRequirementLevel,
  normalizeRequirements as reqNormalize,
  type PosRequirements as Reqs,
} from '$lib/pos/requirements';
import { VOID_WINDOW_DAYS_DEFAULT, VOID_WINDOW_DAYS_MAX } from '$lib/pos/void-window';
import { seedShadowSeries } from '../pos-emission.service';
import { PosError } from './errors';
import { StaleWriteError, staleGuard } from '$server/services/errors';
import {
  normalizePaymentMethods,
  paymentPolicyRevision,
  validatePaymentMethodsWrite,
  type PaymentMethodPolicy,
  type PaymentMethodWrite,
} from './credit-method-policy';
import { lockPosSettingsExclusive, lockPosSettingsShared } from './lock-key';
import { currencyReadPolicy, requirePosCurrency } from './money';
import { memoRequest } from '$server/db/request-memo';
import {
  resolveFreshCapabilitiesReadOnlyInTransaction,
  resolveFreshOperatorCapabilitiesForWriteInTransaction,
  type FreshCapabilitySnapshot,
} from '../rbac.service';

/**
 * POS settings normalization and admission. Every transaction-aware reader keeps
 * the caller's transaction and the settings lock it already owns.
 */
export type PaymentMethod = PaymentMethodPolicy;

/**
 * A ticket is submitted to SUNAT only when EVERY method it was paid with is
 * admissible: one non-admissible tender on a split payment keeps the whole
 * ticket out (a receipt cannot cover part of a sale). An unknown method id
 * (removed from settings after the sale) counts as admissible.
 */
export function emissionAllowedByMethods(
  methods: readonly Pick<PaymentMethod, 'id' | 'sunat'>[],
  payments: readonly { method: string }[],
): boolean {
  const byId = new Map(methods.map((m) => [m.id, m]));
  return payments.every((p) => byId.get(p.method)?.sunat !== false);
}

/** SQL twin of `emissionAllowedByMethods`: true when the ticket (`ticketId`, a column
 *  or subquery reference) has a payment in a method marked "no se declara". */
export function paidWithUndeclaredSql(
  orgId: string,
  ticketId: SQL,
  methods: readonly Pick<PaymentMethod, 'id' | 'sunat'>[],
): SQL {
  const ids = methods.filter((m) => m.sunat === false).map((m) => m.id);
  if (!ids.length) return sql`false`;
  return sql`exists (select 1 from pos_payments p where p.org_id = ${orgId} and p.ticket_id = ${ticketId} and p.method in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}))`;
}

/**
 * `mode: 'shadow'` fires a real (zero-legal-effect) emission to SUNAT's beta
 * sandbox on every ticket, for pipeline validation ahead of a production
 * cutover. `'prod'` is DELIBERATELY not a member of this union — the value
 * doesn't exist yet (spec 2026-08-14-pos-shadow-emission-spec.md §1); a raw
 * string outside `EmissionSettings` is rejected by `validateEmission`.
 */
export interface EmissionSettings {
  mode: 'off' | 'shadow';
  docTypeDefault: EmissionDocType;
}

/** The requirement registry lives in `$lib/pos/requirements` (shared with the
 *  till and the settings page); re-exported so existing imports keep working. */
export {
  REQUIREMENT_LEVELS,
  REQUIREMENT_KINDS,
  REQUIREMENT_ERROR_CODE,
  normalizeRequirements,
  missingRequirements,
} from '$lib/pos/requirements';
export type { RequirementLevel, RequirementKind, PosRequirements } from '$lib/pos/requirements';

export interface PosSettings {
  methods: PaymentMethod[];
  currency: string;
  requireCustomer: boolean;
  allowPriceOverride: boolean;
  emission: EmissionSettings;
  requirements: Reqs;
  /** Spec 148 "Caja automática": `'auto'` opens/closes the shift by itself. */
  shiftMode: 'manual' | 'auto';
}

/**
 * Accepts either shape a `pos_settings.methods` jsonb value may hold: the
 * legacy `string[]` (pre-2026-08-14 rows) or the current `PaymentMethod[]`.
 * A bare string `s` is upgraded to an object, guessing `takesTendered` from
 * the one legacy special-case — `'cash'` may appear as a literal HERE ONLY,
 * a one-time migration guess, never as branching logic elsewhere.
 */
export function normalizeMethods(raw: unknown): PaymentMethod[] {
  return normalizePaymentMethods(raw);
}

// Frozen (incl. the methods array, and each method object) so a stray
// in-place mutation throws instead of silently corrupting defaults for every
// org in the process.
export const DEFAULT_POS_SETTINGS: PosSettings = Object.freeze({
  methods: Object.freeze(
    [
      {
        id: 'cash',
        label: 'Efectivo',
        enabled: true,
        takesTendered: true,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
      {
        id: 'card',
        label: 'Tarjeta',
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
      {
        id: 'yape',
        label: 'Yape',
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
      {
        id: 'plin',
        label: 'Plin',
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
      {
        id: 'transfer',
        label: 'Transferencia',
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
    ].map((m) => Object.freeze(m)),
  ) as PaymentMethod[],
  currency: 'PEN',
  requireCustomer: false,
  allowPriceOverride: true,
  emission: Object.freeze({ mode: 'off', docTypeDefault: '03' }) as EmissionSettings,
  requirements: Object.freeze(reqNormalize({})) as Reqs,
  shiftMode: 'manual',
});

/** Tolerant of a row whose `emission` column predates this slice's migration
 *  default (shouldn't happen post-migration, but a stray legacy row or a hand
 *  edit is cheap to guard against). */
function normalizeEmission(raw: unknown): EmissionSettings {
  const r = raw as Partial<EmissionSettings> | null | undefined;
  return {
    mode: r?.mode === 'shadow' ? 'shadow' : 'off',
    docTypeDefault: r?.docTypeDefault === '01' ? '01' : '03',
  };
}

const normalizeRequirements = reqNormalize;

export interface PosSettingsRead extends PosSettings {
  serviceCorrectionWindowHours: number;
  voidWindowDays: number;
  currencyIssue: 'unsupported_pos_currency' | null;
  supportedCurrencies: readonly string[];
  paymentPolicyRevision: string;
  /** Stale-write token for `updatePosSettings(expectedUpdatedAt)`; null until a row exists. */
  updatedAt: Date | null;
}

type SettingsRow = typeof posSettings.$inferSelect;

function settingsRead(row?: SettingsRow | null): PosSettingsRead {
  const base: PosSettings = row
    ? {
        methods: normalizeMethods(row.methods),
        currency: row.currency,
        requireCustomer: row.requireCustomer,
        allowPriceOverride: row.allowPriceOverride,
        emission: normalizeEmission(row.emission),
        requirements: normalizeRequirements(row.requirements),
        shiftMode: row.shiftMode === 'auto' ? 'auto' : 'manual',
      }
    : {
        ...DEFAULT_POS_SETTINGS,
        methods: DEFAULT_POS_SETTINGS.methods.map((method) => ({ ...method })),
        emission: { ...DEFAULT_POS_SETTINGS.emission },
        requirements: { ...DEFAULT_POS_SETTINGS.requirements },
      };
  const read = { ...base, ...currencyReadPolicy(base.currency) };
  return {
    ...read,
    serviceCorrectionWindowHours: row?.serviceCorrectionWindowHours ?? 24,
    voidWindowDays: row?.voidWindowDays ?? VOID_WINDOW_DAYS_DEFAULT,
    paymentPolicyRevision: paymentPolicyRevision(read),
    updatedAt: row?.updatedAt ?? null,
  };
}

/**
 * GET-only memoisation (brief-debloat-c §3): the three readers below are
 * each called independently — the /pos layout, a page's own service calls,
 * and nested plan/ticket admission reads — and routinely all land in the
 * SAME GET request, each paying its own `withOrgCore` transaction for the
 * identical `pos_settings` row. Share one in-flight/settled row fetch per
 * org for the request's lifetime; `memoRequest` is a no-op outside a GET
 * (see hooks.server.ts's requestMemoHandle), so writes are unaffected.
 * Always fetch the FULL row (never the narrower `{currency}` projection
 * `getPosCurrencyInTx` used to use) so whichever caller runs first satisfies
 * every other caller's shape too.
 */
function fetchPosSettingsRow(
  orgId: string,
  fetchRow: () => Promise<SettingsRow | undefined>,
): Promise<SettingsRow | undefined> {
  return memoRequest(`pos-settings:${orgId}`, fetchRow);
}

export async function getPosSettings(ctx: CoreCtx): Promise<PosSettingsRead> {
  const row = await fetchPosSettingsRow(ctx.tenantId, async () => {
    const [r] = await withOrgCore(ctx, (tx) =>
      tx.select().from(posSettings).where(eq(posSettings.orgId, ctx.tenantId)).limit(1),
    );
    return r;
  });
  return settingsRead(row);
}

export async function getPosSettingsInTx(
  tx: CoreTx,
  orgId: string,
  options: { lock?: boolean } = {},
): Promise<PosSettingsRead> {
  const row = await fetchPosSettingsRow(orgId, async () => {
    // Only runs on a real (unmemoised) fetch — a later call in the same GET
    // request reuses the settled row without acquiring this lock again,
    // which is safe: GET requests never write, so there is nothing for the
    // lock to protect against within one request (see requestMemoHandle).
    if (options.lock !== false) await lockPosSettingsShared(tx, orgId);
    const [r] = await tx.select().from(posSettings).where(eq(posSettings.orgId, orgId)).limit(1);
    return r;
  });
  return settingsRead(row);
}

/** Plan admission already owns a transaction; never acquire another pool connection there. */
export async function getPosCurrencyInTx(tx: CoreTx, orgId: string): Promise<string> {
  const row = await fetchPosSettingsRow(orgId, async () => {
    const [r] = await tx.select().from(posSettings).where(eq(posSettings.orgId, orgId)).limit(1);
    return r;
  });
  return row?.currency ?? DEFAULT_POS_SETTINGS.currency;
}

/** ids unique + non-empty lowercase, at least one enabled, surcharge >= 0. */
function validateMethods(methods: PaymentMethodWrite[]): void {
  validatePaymentMethodsWrite(methods);
}

/** `'prod'` (or anything else) is REJECTED here by construction — it's simply
 *  not one of the two branches, same as an unrecognised docTypeDefault. */
function validateEmission(emission: EmissionSettings): void {
  if (emission.mode !== 'off' && emission.mode !== 'shadow') {
    throw new PosError(`invalid emission mode ${String(emission.mode)}`, 'invalid_emission_mode');
  }
  if (emission.docTypeDefault !== '03' && emission.docTypeDefault !== '01') {
    throw new PosError(
      `invalid emission docTypeDefault ${String(emission.docTypeDefault)}`,
      'invalid_emission_doctype',
    );
  }
}

/** Unlike `normalizeRequirements` (used on READ, where a legacy/malformed row
 *  must degrade to 'off' rather than break the page), a WRITE with a bad
 *  shape should be rejected the same way `validateMethods`/`validateEmission`
 *  reject theirs — as a 400 PosError, not silently coerced then persisted,
 *  and never left to reach the DB layer unchecked. */
function validateRequirements(requirements: Partial<Reqs>): void {
  for (const k of REQ_KINDS) {
    if (requirements[k] !== undefined && !isRequirementLevel(requirements[k])) {
      throw new PosError(
        `invalid requirements.${k} ${String(requirements[k])}`,
        'invalid_requirements',
      );
    }
  }
}

/** A settings patch; `requirements` may name only the kinds it changes. */
export type PosSettingsPatch = Omit<Partial<PosSettings>, 'requirements' | 'methods'> & {
  methods?: PaymentMethodWrite[];
  requirements?: Partial<Reqs>;
  voidWindowDays?: number;
};

/** "Settings: manage" in the current roles decides, not the name of the role: the rule of the CRM
 *  settings. Owners and administrators have it unless a permission rule takes it away.
 *  During a role preview the real and the previewed role must both allow it. */
const isOwnerOrAdministrator = (authority: FreshCapabilitySnapshot) =>
  authority.capabilities.can('settings', 'manage');

/** Page visibility only. The mutation independently locks and rechecks authority. */
export async function canEditBookingServiceCorrectionWindow(ctx: CoreCtx): Promise<boolean> {
  const profile = ctx.profileId;
  if (!profile) return false;
  // The read-only authority snapshot refuses (in SQL) anything but READ ONLY REPEATABLE READ.
  const authority = await getOrgTransactionDb(ctx.db).transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    return withOrgCoreTransaction(ctx, tx, (t) =>
      resolveFreshCapabilitiesReadOnlyInTransaction(t, ctx.tenantId, profile),
    );
  });
  return isOwnerOrAdministrator(authority);
}

export async function setPosBookingServiceCorrectionWindow(
  ctx: CoreCtx,
  hours: number,
  expectedUpdatedAt?: Date,
) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 8760)
    throw new PosError('invalid service correction window', 'invalid_service_correction_window');
  const profile = ctx.profileId;
  if (!profile) throw new PosError('owner or administrator required', 'forbidden');
  return withOrgCore(ctx, async (tx) => {
    // Same order as the correction (authority before POS settings).
    const authority = await resolveFreshOperatorCapabilitiesForWriteInTransaction(
      tx,
      ctx.tenantId,
      profile,
    );
    if (!isOwnerOrAdministrator(authority))
      throw new PosError('owner or administrator required', 'forbidden');
    await lockPosSettingsExclusive(tx, ctx.tenantId);
    const scope = eq(posSettings.orgId, ctx.tenantId);
    const [before] = await tx.select().from(posSettings).where(scope);
    const [row] = before
      ? await tx
          .update(posSettings)
          .set({ serviceCorrectionWindowHours: hours, updatedAt: new Date() })
          .where(and(scope, staleGuard(posSettings.updatedAt, expectedUpdatedAt)))
          .returning()
      : await tx
          .insert(posSettings)
          .values({ orgId: ctx.tenantId, serviceCorrectionWindowHours: hours })
          .returning();
    if (!row) throw new StaleWriteError(settingsRead(before));
    return settingsRead(row);
  });
}

export async function updatePosSettings(
  ctx: CoreCtx,
  patch: PosSettingsPatch,
  expectedUpdatedAt?: Date,
): Promise<PosSettingsRead> {
  const row = await withOrgCore(ctx, async (tx) => {
    await lockPosSettingsExclusive(tx, ctx.tenantId);
    const [stored] = await tx
      .select()
      .from(posSettings)
      .where(eq(posSettings.orgId, ctx.tenantId))
      .limit(1);
    const current = settingsRead(stored);
    const { requirements: reqPatch, methods: methodPatch, voidWindowDays, ...rest } = patch;
    if (
      voidWindowDays !== undefined &&
      !(
        Number.isInteger(voidWindowDays) &&
        voidWindowDays >= 0 &&
        voidWindowDays <= VOID_WINDOW_DAYS_MAX
      )
    )
      throw new PosError('invalid void window', 'invalid_void_window');
    const methodsPresent = Object.hasOwn(patch, 'methods');
    if (methodsPresent) validateMethods(methodPatch as PaymentMethodWrite[]);
    const next: PosSettings = {
      ...current,
      ...rest,
      methods: methodsPresent ? normalizePaymentMethods(methodPatch) : current.methods,
    };
    next.currency = requirePosCurrency(next.currency);
    if (reqPatch) {
      validateRequirements(reqPatch);
      next.requirements = reqNormalize({ ...current.requirements, ...reqPatch });
    }
    validateEmission(next.emission);
    if (next.shiftMode !== 'manual' && next.shiftMode !== 'auto')
      throw new PosError(`invalid shift mode ${String(next.shiftMode)}`, 'invalid_shift_mode');
    validateRequirements(next.requirements);
    next.requirements = normalizeRequirements(next.requirements);

    let updated: SettingsRow;
    if (!stored) {
      [updated] = await tx
        .insert(posSettings)
        // `next` carries the null `updatedAt` of a row that does not exist yet.
        .values({ orgId: ctx.tenantId, ...next, updatedAt: new Date(), voidWindowDays })
        .returning();
    } else {
      const set: Partial<typeof posSettings.$inferInsert> = { updatedAt: new Date() };
      if (methodsPresent) set.methods = next.methods;
      if (Object.hasOwn(patch, 'currency')) set.currency = next.currency;
      if (Object.hasOwn(patch, 'requireCustomer')) set.requireCustomer = next.requireCustomer;
      if (Object.hasOwn(patch, 'allowPriceOverride'))
        set.allowPriceOverride = next.allowPriceOverride;
      if (Object.hasOwn(patch, 'emission')) set.emission = next.emission;
      if (Object.hasOwn(patch, 'requirements')) set.requirements = next.requirements;
      if (Object.hasOwn(patch, 'shiftMode')) set.shiftMode = next.shiftMode;
      if (voidWindowDays !== undefined) set.voidWindowDays = voidWindowDays;
      [updated] = await tx
        .update(posSettings)
        .set(set)
        .where(
          and(
            eq(posSettings.orgId, ctx.tenantId),
            staleGuard(posSettings.updatedAt, expectedUpdatedAt),
          ),
        )
        .returning();
      // The row is locked above, so a miss can only be a stale token.
      if (!updated) throw new StaleWriteError(settingsRead(stored));
    }
    // Enabling shadow mode auto-seeds the beta series if absent (spec §2),
    // idempotently, in the SAME transaction as the settings write.
    if (next.emission.mode === 'shadow') await seedShadowSeries(tx, ctx.tenantId);
    return updated;
  });
  return settingsRead(row);
}
