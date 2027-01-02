import { and, eq, asc, inArray } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { versionedRead } from './org-data-version';
import { StaleWriteError, staleGuard, nextWriteTimestamp } from './errors';
import type { CoreTx } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  schedResources,
  schedSchedules,
  schedAvailability,
  schedEventKinds,
  schedEventTypes,
  schedEventTypeResources,
  schedLinks,
} from '$server/db/pg-scheduling-schema';
import { finProducts } from '$server/db/pg-finance-schema';
import { getPosCurrencyInTx } from './pos/settings';
import type {
  SchedResource,
  SchedEventType,
  SchedAvailability,
  SchedLink,
} from '$server/db/pg-scheduling-schema';
import type { CalKind } from '$lib/components/scheduling/calendar/types';

/**
 * Data access for the scheduling module's configuration entities: resources
 * (staff), their availability schedules, event types, and shareable links.
 * Booking creation + slot computation live in their own services. Every query
 * routes through withOrgCore so RLS forces org isolation.
 */

// ── Resources ────────────────────────────────────────────────────────────────

export function listResources(ctx: CoreCtx): Promise<SchedResource[]> {
  return versionedRead(ctx.tenantId, ['scheduling'], 'resources', () =>
    withOrgCore(ctx, (tx) =>
      tx
        .select()
        .from(schedResources)
        .where(eq(schedResources.orgId, ctx.tenantId))
        .orderBy(asc(schedResources.name)),
    ),
  );
}

export interface ResourceInput {
  name: string;
  kind?: string;
  profileId?: string | null;
  email?: string | null;
  timezone?: string;
  color?: string | null;
  active?: boolean;
}

/** Inserts the default Mon–Fri 09:00–17:00 schedule for a resource inside the
 *  caller's tx, so it's immediately bookable. Shared by `createResource` here
 *  and `hr.service`'s `enrolEmployee` (both its create and reuse branches) —
 *  the one place that knows what "a resource's default schedule" looks like. */
export async function seedDefaultSchedule(
  tx: CoreTx,
  orgId: string,
  resourceId: string,
  timezone: string,
): Promise<void> {
  const [sched] = await tx
    .insert(schedSchedules)
    .values({ orgId, resourceId, timezone, isDefault: true })
    .returning();
  await tx.insert(schedAvailability).values({
    orgId,
    scheduleId: sched.id,
    days: [1, 2, 3, 4, 5],
    startTime: '09:00',
    endTime: '17:00',
    date: null,
  });
}

export async function createResource(ctx: CoreCtx, input: ResourceInput): Promise<SchedResource> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .insert(schedResources)
      .values({
        orgId: ctx.tenantId,
        name: input.name,
        kind: input.kind ?? 'staff',
        profileId: input.profileId ?? null,
        email: input.email ?? null,
        timezone: input.timezone ?? 'America/Lima',
        color: input.color ?? null,
        active: input.active ?? true,
      })
      .returning();
    await seedDefaultSchedule(tx, ctx.tenantId, row.id, row.timezone);
    return row;
  });
}

export async function updateResource(
  ctx: CoreCtx,
  id: string,
  patch: Partial<ResourceInput>,
): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx
      .update(schedResources)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
        ...(patch.profileId !== undefined ? { profileId: patch.profileId } : {}),
        ...(patch.email !== undefined ? { email: patch.email } : {}),
        ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.active !== undefined ? { active: patch.active } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(schedResources.id, id), eq(schedResources.orgId, ctx.tenantId))),
  );
}

export async function deleteResource(ctx: CoreCtx, id: string): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx
      .delete(schedResources)
      .where(and(eq(schedResources.id, id), eq(schedResources.orgId, ctx.tenantId))),
  );
}

// ── Availability ─────────────────────────────────────────────────────────────

export interface ResourceSchedule {
  scheduleId: string;
  timezone: string;
  /** Stale-write token for `replaceAvailability(expectedUpdatedAt)`. */
  updatedAt: Date;
  rules: SchedAvailability[];
}

/** The default schedule (+ its availability rows) for a resource, if any. */
export async function getResourceSchedule(
  ctx: CoreCtx,
  resourceId: string,
): Promise<ResourceSchedule | null> {
  return (await getResourceSchedules(ctx, [resourceId]))[0]!;
}

/** `getResourceSchedule` for many resources, in the order of `resourceIds`: two reads, whatever
 *  the size of the team. */
export async function getResourceSchedules(
  ctx: CoreCtx,
  resourceIds: string[],
): Promise<(ResourceSchedule | null)[]> {
  if (!resourceIds.length) return [];
  const ids = [...new Set(resourceIds)].sort();
  const byResource = await versionedRead(
    ctx.tenantId,
    ['scheduling'],
    `resource-schedules:${ids.join(',')}`,
    () => loadResourceSchedules(ctx, ids),
  );
  return resourceIds.map((id) => byResource.get(id) ?? null);
}

function loadResourceSchedules(
  ctx: CoreCtx,
  resourceIds: string[],
): Promise<Map<string, ResourceSchedule>> {
  return withOrgCore(ctx, async (tx) => {
    // The default schedule is the oldest one of the resource.
    const schedules = await tx
      .selectDistinctOn([schedSchedules.resourceId])
      .from(schedSchedules)
      .where(
        and(
          inArray(schedSchedules.resourceId, resourceIds),
          eq(schedSchedules.orgId, ctx.tenantId),
        ),
      )
      .orderBy(
        asc(schedSchedules.resourceId),
        asc(schedSchedules.createdAt),
        asc(schedSchedules.id),
      );
    if (!schedules.length) return new Map();
    const rules = await tx
      .select()
      .from(schedAvailability)
      .where(
        inArray(
          schedAvailability.scheduleId,
          schedules.map((s) => s.id),
        ),
      );
    return new Map(
      schedules.map((s) => [
        s.resourceId,
        {
          scheduleId: s.id,
          timezone: s.timezone,
          updatedAt: s.updatedAt,
          rules: rules.filter((r) => r.scheduleId === s.id),
        },
      ]),
    );
  });
}

/** The resource's default schedule, CREATED (with no rules) when it has none.
 *  `createResource` seeds one, but resources inserted by imports / staff
 *  scripts skip that path (prod: Milagros, 2026-09-30) — and without a row the
 *  availability editor could never save. Throws when the resource is not this
 *  org's. */
export async function ensureResourceSchedule(
  ctx: CoreCtx,
  resourceId: string,
): Promise<ResourceSchedule> {
  const existing = await getResourceSchedule(ctx, resourceId);
  if (existing) return existing;
  return withOrgCore(ctx, async (tx) => {
    const [res] = await tx
      .select({ id: schedResources.id, timezone: schedResources.timezone })
      .from(schedResources)
      .where(and(eq(schedResources.id, resourceId), eq(schedResources.orgId, ctx.tenantId)))
      .limit(1);
    if (!res) throw new Error('resource not found');
    const [sched] = await tx
      .insert(schedSchedules)
      .values({ orgId: ctx.tenantId, resourceId, timezone: res.timezone, isDefault: true })
      .returning();
    return {
      scheduleId: sched.id,
      timezone: sched.timezone,
      updatedAt: sched.updatedAt,
      rules: [],
    };
  });
}

export interface AvailabilityRuleInput {
  days: number[];
  startTime: string;
  endTime: string;
  date?: string | null;
}

/** Replace the whole rule set for a schedule (the editor saves the full list).
 *  Returns the new stale-write token. */
export async function replaceAvailability(
  ctx: CoreCtx,
  scheduleId: string,
  timezone: string,
  rules: AvailabilityRuleInput[],
  expectedUpdatedAt?: Date,
): Promise<{ updatedAt: Date }> {
  return withOrgCore(ctx, async (tx) => {
    // Ownership guard: the schedule must belong to this org.
    const [sched] = await tx
      .select()
      .from(schedSchedules)
      .where(and(eq(schedSchedules.id, scheduleId), eq(schedSchedules.orgId, ctx.tenantId)))
      .limit(1);
    if (!sched) throw new Error('schedule not found');
    const [updated] = await tx
      .update(schedSchedules)
      .set({ timezone, updatedAt: new Date() })
      .where(
        and(
          eq(schedSchedules.id, scheduleId),
          staleGuard(schedSchedules.updatedAt, expectedUpdatedAt),
        ),
      )
      .returning({ updatedAt: schedSchedules.updatedAt });
    if (!updated) {
      const current = await tx
        .select()
        .from(schedAvailability)
        .where(eq(schedAvailability.scheduleId, scheduleId));
      throw new StaleWriteError<ResourceSchedule>({
        scheduleId,
        timezone: sched.timezone,
        updatedAt: sched.updatedAt,
        rules: current,
      });
    }
    await tx.delete(schedAvailability).where(eq(schedAvailability.scheduleId, scheduleId));
    if (rules.length) {
      await tx.insert(schedAvailability).values(
        rules.map((r) => ({
          orgId: ctx.tenantId,
          scheduleId,
          days: r.days,
          startTime: r.startTime,
          endTime: r.endTime,
          date: r.date ?? null,
        })),
      );
    }
    return updated;
  });
}

// ── Event kinds ──────────────────────────────────────────────────────────────
// Org-defined category on every calendar entry (booking or event type) — spec
// 2026-09-08-hub-scheduling-calendar-views-tags-spec §1/§2.1. Independent from
// event types (bookable services), which each carry a default kind via kindId.

function toCalKind(row: {
  id: string;
  name: string;
  color: string;
  isDefault: boolean;
  position: number;
}): CalKind {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    isDefault: row.isDefault,
    position: row.position,
  };
}

/** Ordered by position, name. Read only: an org gets its default kinds when it is created
 * (`bootstrapOrganization`); older orgs got them from the one-time fill migration
 * `20261204120000_sched_event_kinds_default_fill.sql`. An org that still has none gets []. */
export function listEventKinds(ctx: CoreCtx): Promise<CalKind[]> {
  return versionedRead(ctx.tenantId, ['scheduling'], 'event-kinds', () =>
    withOrgCore(ctx, async (tx) => {
      const rows = await tx
        .select()
        .from(schedEventKinds)
        .where(eq(schedEventKinds.orgId, ctx.tenantId))
        .orderBy(asc(schedEventKinds.position), asc(schedEventKinds.name));
      return rows.map(toCalKind);
    }),
  );
}

export interface EventKindInput {
  name: string;
  color: string;
}

export async function createEventKind(ctx: CoreCtx, input: EventKindInput): Promise<CalKind> {
  const row = await withOrgCore(ctx, async (tx) => {
    const existing = await tx
      .select({ position: schedEventKinds.position })
      .from(schedEventKinds)
      .where(eq(schedEventKinds.orgId, ctx.tenantId));
    const nextPosition = existing.length ? Math.max(...existing.map((k) => k.position)) + 1 : 0;
    const [r] = await tx
      .insert(schedEventKinds)
      .values({
        orgId: ctx.tenantId,
        name: input.name,
        color: input.color,
        position: nextPosition,
      })
      .returning();
    return r;
  });
  return toCalKind(row);
}

export interface EventKindPatch {
  name?: string;
  color?: string;
  position?: number;
  isDefault?: boolean;
  active?: boolean;
}

export async function updateEventKind(
  ctx: CoreCtx,
  id: string,
  patch: EventKindPatch,
): Promise<CalKind> {
  const row = await withOrgCore(ctx, async (tx) => {
    if (patch.isDefault === true) {
      // Clear the previous default in the same transaction — the partial unique
      // index on (org_id) where is_default forbids two defaults at once.
      await tx
        .update(schedEventKinds)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(schedEventKinds.orgId, ctx.tenantId), eq(schedEventKinds.isDefault, true)));
    }
    const [r] = await tx
      .update(schedEventKinds)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.position !== undefined ? { position: patch.position } : {}),
        ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
        ...(patch.active !== undefined ? { active: patch.active } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(schedEventKinds.id, id), eq(schedEventKinds.orgId, ctx.tenantId)))
      .returning();
    if (!r) throw new Error('event kind not found');
    return r;
  });
  return toCalKind(row);
}

export class DefaultKindDeleteError extends Error {
  constructor() {
    super('cannot delete the default event kind');
    this.name = 'DefaultKindDeleteError';
  }
}

/** FK `on delete set null` on sched_bookings/sched_event_types handles references. */
export async function deleteEventKind(ctx: CoreCtx, id: string): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({ isDefault: schedEventKinds.isDefault })
      .from(schedEventKinds)
      .where(and(eq(schedEventKinds.id, id), eq(schedEventKinds.orgId, ctx.tenantId)))
      .limit(1);
    if (!row) return; // idempotent delete of a missing/foreign id
    if (row.isDefault) throw new DefaultKindDeleteError();
    await tx
      .delete(schedEventKinds)
      .where(and(eq(schedEventKinds.id, id), eq(schedEventKinds.orgId, ctx.tenantId)));
  });
}

/** Validate a kindId belongs to this org, inside an already-open tx — used by
 *  createBooking/upsertEventType so a stale/foreign kind id never lands on a row. */
export async function assertOrgEventKind(tx: CoreTx, orgId: string, kindId: string): Promise<void> {
  const [hit] = await tx
    .select({ id: schedEventKinds.id })
    .from(schedEventKinds)
    .where(and(eq(schedEventKinds.id, kindId), eq(schedEventKinds.orgId, orgId)))
    .limit(1);
  if (!hit) throw new Error('invalid kindId');
}

// ── Event types ──────────────────────────────────────────────────────────────

export interface EventTypeWithResources extends SchedEventType {
  resourceIds: string[];
}

/** `listEventTypes` adds the service's catalog money, which the appointment
 *  form's Services table shows as its Price column. */
export interface EventTypeListRow extends EventTypeWithResources {
  /** `fin_products.unit_price` reached through `productId`; null when the
   *  service carries no product, or the product is inactive/missing. Never 0 —
   *  "not priced" and "free" are different answers. */
  price: number | null;
  /** `fin_products` has no currency column, so this is the ORG currency
   *  (`pos_settings.currency`, the same rule `SellableRow` prices follow).
   *  Null when POS has no settings row to read it from. */
  currency: string | null;
}

/** A catalog `numeric` as a display number. Unparseable stays null rather than
 *  becoming a 0 the operator would read as "free". Shared with the booking
 *  detail's visit facet, which reads the same column the same way. */
export function catalogPrice(stored: string | null): number | null {
  if (stored == null) return null;
  const n = Number(stored);
  return Number.isFinite(n) ? n : null;
}

export function listEventTypes(ctx: CoreCtx): Promise<EventTypeListRow[]> {
  // Prices and the currency come from `catalog` tables.
  return versionedRead(ctx.tenantId, ['scheduling', 'catalog'], 'event-types', () =>
    loadEventTypes(ctx),
  );
}

function loadEventTypes(ctx: CoreCtx): Promise<EventTypeListRow[]> {
  return withOrgCore(ctx, async (tx) => {
    const joined = await tx
      .select({ type: schedEventTypes, unitPrice: finProducts.unitPrice })
      .from(schedEventTypes)
      .leftJoin(
        finProducts,
        and(
          eq(finProducts.id, schedEventTypes.productId),
          eq(finProducts.orgId, ctx.tenantId),
          eq(finProducts.active, true),
        ),
      )
      .where(eq(schedEventTypes.orgId, ctx.tenantId))
      .orderBy(asc(schedEventTypes.title));
    const types = joined.map((r) => ({ ...r.type, price: catalogPrice(r.unitPrice) }));
    if (!types.length) return [];
    // One org currency for every price. POS being off or unconfigured must not
    // cost the caller the event types, so an absent settings table reads null.
    const currency = await getPosCurrencyInTx(tx, ctx.tenantId).catch((e: unknown) => {
      console.error('[scheduling] org currency lookup failed (event types stand)', e);
      return null;
    });
    const links = await tx
      .select()
      .from(schedEventTypeResources)
      .where(
        and(
          eq(schedEventTypeResources.orgId, ctx.tenantId),
          inArray(
            schedEventTypeResources.eventTypeId,
            types.map((t) => t.id),
          ),
        ),
      );
    const byType = new Map<string, string[]>();
    for (const l of links) {
      const list = byType.get(l.eventTypeId) ?? [];
      list.push(l.resourceId);
      byType.set(l.eventTypeId, list);
    }
    return types.map((t) => ({ ...t, resourceIds: byType.get(t.id) ?? [], currency }));
  });
}

export async function getEventType(
  ctx: CoreCtx,
  id: string,
): Promise<EventTypeWithResources | null> {
  return withOrgCore(ctx, async (tx) => {
    const [t] = await tx
      .select()
      .from(schedEventTypes)
      .where(and(eq(schedEventTypes.id, id), eq(schedEventTypes.orgId, ctx.tenantId)))
      .limit(1);
    if (!t) return null;
    const links = await tx
      .select({ resourceId: schedEventTypeResources.resourceId })
      .from(schedEventTypeResources)
      .where(eq(schedEventTypeResources.eventTypeId, id));
    return { ...t, resourceIds: links.map((l) => l.resourceId) };
  });
}

/** Normalize the per-service weekly windows payload → {days,startTime,endTime}[]. */
export function parseScheduleRules(
  raw: unknown,
): Array<{ days: number[]; startTime: string; endTime: string }> {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Record<string, unknown>>)
    .filter((r) => Array.isArray(r.days) && r.startTime && r.endTime)
    .map((r) => ({
      days: (r.days as unknown[]).map(Number),
      startTime: String(r.startTime),
      endTime: String(r.endTime),
    }));
}

export interface EventTypeInput {
  slug: string;
  title: string;
  description?: string | null;
  length: number;
  slotInterval?: number | null;
  beforeBuffer?: number;
  afterBuffer?: number;
  minimumBookingNotice?: number;
  periodType?: string;
  periodDays?: number | null;
  schedulingType?: string | null;
  useCustomSchedule?: boolean;
  scheduleRules?: Array<{ days: number[]; startTime: string; endTime: string }>;
  requiresConfirmation?: boolean;
  public?: boolean;
  color?: string | null;
  productId?: string | null;
  /** Default event kind for bookings of this service (spec §1/§2.1). Validated
   *  as an org kind when set; undefined leaves the column untouched on update. */
  kindId?: string | null;
  active?: boolean;
  resourceIds: string[];
}

export async function upsertEventType(
  ctx: CoreCtx,
  input: EventTypeInput,
  id?: string,
  expectedUpdatedAt?: Date,
  onUpdated?: (updatedAt: Date) => void,
): Promise<string> {
  return withOrgCore(ctx, async (tx) => {
    if (input.kindId) await assertOrgEventKind(tx, ctx.tenantId, input.kindId);
    const values = {
      orgId: ctx.tenantId,
      slug: input.slug,
      title: input.title,
      description: input.description ?? null,
      length: input.length,
      slotInterval: input.slotInterval ?? null,
      beforeBuffer: input.beforeBuffer ?? 0,
      afterBuffer: input.afterBuffer ?? 0,
      minimumBookingNotice: input.minimumBookingNotice ?? 120,
      periodType: input.periodType ?? 'rolling',
      periodDays: input.periodDays ?? null,
      schedulingType: input.schedulingType ?? null,
      useCustomSchedule: input.useCustomSchedule ?? false,
      scheduleRules: input.scheduleRules ?? [],
      requiresConfirmation: input.requiresConfirmation ?? false,
      public: input.public ?? true,
      color: input.color ?? null,
      productId: input.productId ?? null,
      kindId: input.kindId ?? null,
      active: input.active ?? true,
      updatedAt: new Date(),
    };
    let eventTypeId = id;
    if (id) {
      // Catalog-owned rows (`product_id` set) take title/active ONLY from
      // the product, via scheduling-catalog-sync.ts — never from this API
      // (spec 2026-10-10-hub-catalog-service-unification §Slice 3 D7). The
      // schema still accepts both fields for the legacy orphan rows this
      // guard doesn't touch (no `product_id`).
      const [current] = await tx
        .select({
          productId: schedEventTypes.productId,
          title: schedEventTypes.title,
          active: schedEventTypes.active,
        })
        .from(schedEventTypes)
        .where(and(eq(schedEventTypes.id, id), eq(schedEventTypes.orgId, ctx.tenantId)))
        .limit(1);
      if (current?.productId) {
        values.title = current.title;
        values.active = current.active;
      }
      if (!current) throw new Error('event type not found');
      const [updated] = await tx
        .update(schedEventTypes)
        .set({ ...values, updatedAt: nextWriteTimestamp(schedEventTypes.updatedAt) })
        .where(
          and(
            eq(schedEventTypes.id, id),
            eq(schedEventTypes.orgId, ctx.tenantId),
            staleGuard(schedEventTypes.updatedAt, expectedUpdatedAt),
          ),
        )
        .returning({ updatedAt: schedEventTypes.updatedAt });
      if (!updated) {
        const [latest] = await tx
          .select()
          .from(schedEventTypes)
          .where(and(eq(schedEventTypes.id, id), eq(schedEventTypes.orgId, ctx.tenantId)));
        if (!latest) throw new Error('event type not found');
        throw new StaleWriteError(latest);
      }
      onUpdated?.(updated.updatedAt);
    } else {
      const [row] = await tx
        .insert(schedEventTypes)
        .values(values)
        .returning({ id: schedEventTypes.id });
      eventTypeId = row.id;
    }
    if (!eventTypeId) throw new Error('event type upsert failed');
    // Sync the M:N resource assignment.
    await tx
      .delete(schedEventTypeResources)
      .where(eq(schedEventTypeResources.eventTypeId, eventTypeId));
    if (input.resourceIds.length) {
      await tx.insert(schedEventTypeResources).values(
        input.resourceIds.map((resourceId) => ({
          orgId: ctx.tenantId,
          eventTypeId: eventTypeId!,
          resourceId,
        })),
      );
    }
    return eventTypeId;
  });
}

export async function deleteEventType(ctx: CoreCtx, id: string): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx
      .delete(schedEventTypes)
      .where(and(eq(schedEventTypes.id, id), eq(schedEventTypes.orgId, ctx.tenantId))),
  );
}

// ── Links ────────────────────────────────────────────────────────────────────

export function listLinks(ctx: CoreCtx): Promise<SchedLink[]> {
  return withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(schedLinks)
      .where(eq(schedLinks.orgId, ctx.tenantId))
      .orderBy(asc(schedLinks.title)),
  );
}

export interface LinkInput {
  slug: string;
  title: string;
  description?: string | null;
  eventTypeIds: string[];
  resourceId?: string | null;
  active?: boolean;
  expiresAt?: Date | null;
}

export async function upsertLink(ctx: CoreCtx, input: LinkInput, id?: string): Promise<string> {
  return withOrgCore(ctx, async (tx) => {
    const values = {
      orgId: ctx.tenantId,
      slug: input.slug,
      title: input.title,
      description: input.description ?? null,
      eventTypeIds: input.eventTypeIds,
      resourceId: input.resourceId ?? null,
      active: input.active ?? true,
      expiresAt: input.expiresAt ?? null,
      updatedAt: new Date(),
    };
    if (id) {
      await tx
        .update(schedLinks)
        .set(values)
        .where(and(eq(schedLinks.id, id), eq(schedLinks.orgId, ctx.tenantId)));
      return id;
    }
    const [row] = await tx.insert(schedLinks).values(values).returning({ id: schedLinks.id });
    return row.id;
  });
}

export async function deleteLink(ctx: CoreCtx, id: string): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx.delete(schedLinks).where(and(eq(schedLinks.id, id), eq(schedLinks.orgId, ctx.tenantId))),
  );
}
