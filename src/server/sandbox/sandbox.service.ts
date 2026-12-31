/**
 * Sandbox data layer (spec 010 FR-003/FR-007): the RBAC + RLS wrapper around
 * the pure query compiler, and CRUD for the user-authored elements.
 *
 * Every read goes through the SAME gates as the human UI path —
 * the organization module switch, `hasOrgCapability(module,'view')`,
 * `resolveOwnerScope`, `shouldMaskSensitive`
 * and `withOrgCore` (RLS) — so one generic endpoint stays exactly as safe as
 * the bespoke routes it replaces.
 */
import { sql } from 'drizzle-orm';
import { requireCoreCtx, type CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { listModuleStates } from '$server/services/modules.service';
import {
  hasOrgCapability,
  resolveOwnerScope,
  shouldMaskSensitive,
} from '$server/services/rbac.service';
import { isDataBlock, type BlockSpec, type Listens } from '$lib/sandbox/blocks/schema';
import { validateListens } from './blocks';
import { DATASETS, datasetCatalogEntry, findDataset, type Dataset } from './datasets';
import { compile, SandboxQueryError, type QuerySpec } from './query-compiler';
import { UUID_RE } from './uuid';

/** Shown to an element whose author may not read a sensitive column. */
export const MASKED = '***';

const QUERY_TIMEOUT_MS = 5000;
/** html + css + js, per contract §3. */
export const ELEMENT_MAX_BYTES = 64 * 1024;

export interface QueryResult {
  dataset: string;
  columns: Array<{ name: string; type: string }>;
  rows: Record<string, unknown>[];
  /** True when the row count hit the (clamped) limit — there may be more. */
  limited: boolean;
  elapsedMs: number;
}

function isDatasetEnabled(dataset: Dataset, states: Record<string, boolean>): boolean {
  return dataset.toggleIds.some((toggleId) => states[toggleId] !== false);
}

/** Enabled datasets whose RBAC module the caller may `view`. */
export async function listDatasets(locals: App.Locals) {
  const states = await listModuleStates(await requireCoreCtx(locals));
  const allowed: ReturnType<typeof datasetCatalogEntry>[] = [];
  for (const dataset of DATASETS) {
    if (
      isDatasetEnabled(dataset, states) &&
      (await hasOrgCapability(locals, dataset.module, 'view'))
    ) {
      allowed.push(datasetCatalogEntry(dataset));
    }
  }
  return allowed;
}

/** Every dataset's schema (ids, columns, types; never rows) for callers without a user (spec 136 MCP). */
export const datasetCatalog = () => DATASETS.map(datasetCatalogEntry);

async function requireDatasetView(
  locals: App.Locals,
  spec: QuerySpec,
): Promise<{ dataset: Dataset; ctx: CoreCtx }> {
  const dataset = findDataset(spec?.dataset);
  if (!dataset) throw new SandboxQueryError('unknown dataset', 'dataset');
  const ctx = await requireCoreCtx(locals);
  const states = await listModuleStates(ctx);
  if (!isDatasetEnabled(dataset, states)) {
    throw new SandboxQueryError(
      'This module is switched off for this organization.',
      'dataset',
      404,
      'module_disabled',
    );
  }
  if (!(await hasOrgCapability(locals, dataset.module, 'view'))) {
    throw new SandboxQueryError(
      `Your role does not permit 'view' on ${dataset.module}.`,
      'dataset',
      403,
    );
  }
  return { dataset, ctx };
}

export async function runQuery(locals: App.Locals, spec: QuerySpec): Promise<QueryResult> {
  const { dataset, ctx } = await requireDatasetView(locals, spec);

  // Record-level scoping uses the REGISTRY's owner expression, not the column
  // name rbac.service reports — the registry is the only identifier source.
  const owner = await resolveOwnerScope(locals, dataset.module);
  let ownerScope: { column: string; profileId: string } | undefined;
  if (owner.scoped) {
    // Fail closed: a role limited to its own records must never widen to the
    // whole org because a dataset has no owner column or the profile is unknown.
    if (!dataset.ownerColumn || !owner.profileId) {
      throw new SandboxQueryError(
        `Your role only permits your own ${dataset.module} records; this dataset cannot be owner-scoped.`,
        'dataset',
        403,
      );
    }
    ownerScope = { column: dataset.ownerColumn, profileId: owner.profileId };
  }

  // Masking is decided BEFORE compiling so a masked column can't leak through
  // a where/orderBy/groupBy/min/max side channel (security review 2026-10-16).
  const mask = await shouldMaskSensitive(locals, dataset.module);
  const compiled = compile(spec, dataset, { orgId: ctx.tenantId, ownerScope, restrictPii: mask });
  const piiColumns = mask ? compiled.columns.filter((c) => c.pii).map((c) => c.name) : [];

  const startedAt = performance.now();
  const rows = await withOrgCore(ctx, async (tx) => {
    // A sandbox element is user-authored and may ask for an expensive shape;
    // 5 s keeps one bad query from holding the RLS connection.
    await tx.execute(
      sql`select set_config('statement_timeout', ${String(QUERY_TIMEOUT_MS)}, true)`,
    );
    return (await tx.execute(compiled.sql)) as unknown as Record<string, unknown>[];
  });
  const elapsedMs = Math.round(performance.now() - startedAt);

  if (piiColumns.length > 0) {
    for (const row of rows) {
      for (const name of piiColumns) if (row[name] !== null) row[name] = MASKED;
    }
  }

  return {
    dataset: dataset.id,
    columns: compiled.columns.map((c) => ({ name: c.name, type: c.type })),
    rows,
    limited: rows.length >= compiled.limit,
    elapsedMs,
  };
}

export interface SandboxElement {
  id: string;
  page: string;
  title: string;
  html: string;
  css: string;
  js: string;
  /** Block kit (spec 049): set for a JSON-described block, null for custom code. */
  spec: BlockSpec | null;
  w: number;
  h: number;
  position: number;
  createdBy: string | null;
  updatedAt: string;
  /** Library rows only: visible to every admin of the org once true. */
  published: boolean;
  /** `created_by` is the viewer — the UI shows share/remove only then. */
  mine: boolean;
}

export const LIBRARY_PAGE = 'library';

export interface SandboxElementInput {
  id?: string;
  page?: string;
  title?: string;
  html?: string;
  css?: string;
  js?: string;
  /** Already validated by `validateBlockSpec` (routes); stored as jsonb. */
  spec?: BlockSpec;
  w?: number;
  h?: number;
  position?: number;
  published?: boolean;
  /** The org API key that wrote it (spec 136); null for a person. */
  writtenByKey?: string;
  /**
   * Replace the block's connections in the SAME transaction as the other fields (spec 150):
   * a refusal (custom element, stale column) writes nothing. Needs `id`.
   */
  listens?: Listens;
}

/** Library rows belong to their creator: nobody else updates or deletes them (spec 014 FR-003). */
const libraryWritable = (ctx: CoreCtx) =>
  sql`(page <> ${LIBRARY_PAGE} or created_by::text = ${ctx.profileId ?? ''})`;

const elementColumns = (ctx: CoreCtx) =>
  sql`id::text, page, title, html, css, js, spec, w, h, position, created_by::text as "createdBy", updated_at as "updatedAt", published, (created_by::text = ${ctx.profileId ?? ''}) as mine`;

/** jsonb comes back parsed from pg; a text driver would hand us the string. */
function specOf(value: unknown): BlockSpec | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as BlockSpec;
    } catch {
      return null;
    }
  }
  return value as BlockSpec;
}

function rowToElement(row: Record<string, unknown>): SandboxElement {
  return {
    id: String(row.id),
    page: String(row.page),
    title: String(row.title),
    html: String(row.html ?? ''),
    css: String(row.css ?? ''),
    js: String(row.js ?? ''),
    spec: specOf(row.spec),
    w: Number(row.w),
    h: Number(row.h),
    position: Number(row.position),
    createdBy: (row.createdBy as string | null) ?? null,
    updatedAt: new Date(row.updatedAt as string | Date).toISOString(),
    published: Boolean(row.published),
    mine: Boolean(row.mine),
  };
}

function assertSize(input: SandboxElementInput): void {
  const bytes =
    (['html', 'css', 'js'] as const).reduce(
      (total, key) => total + Buffer.byteLength(input[key] ?? '', 'utf8'),
      0,
    ) + (input.spec ? Buffer.byteLength(JSON.stringify(input.spec), 'utf8') : 0);
  if (bytes > ELEMENT_MAX_BYTES) {
    throw new SandboxQueryError(
      `element code is ${bytes} bytes; the limit is ${ELEMENT_MAX_BYTES}`,
      'html',
    );
  }
}

function rows(result: unknown): Record<string, unknown>[] {
  return result as Record<string, unknown>[];
}

/** `${id}::uuid` on a non-uuid is a Postgres 22P02 — a 500 for a caller
 *  mistake. Reject it as the 400 it is, before any SQL runs. */
function requireUuid(id: unknown, field: string): string {
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new SandboxQueryError('invalid element id', field);
  }
  return id;
}

export function listElements(ctx: CoreCtx, page = 'default'): Promise<SandboxElement[]> {
  return withOrgCore(ctx, async (tx: CoreTx) => {
    const result = rows(
      await tx.execute(sql`
        select ${elementColumns(ctx)} from sandbox_elements
        where org_id = ${ctx.tenantId} and page = ${page}
          and (${page} <> ${LIBRARY_PAGE} or published or created_by::text = ${ctx.profileId ?? ''})
        order by position asc, id asc
      `),
    );
    return result.map(rowToElement);
  });
}

/**
 * The stored connections of a data block, read under a row lock so a concurrent
 * `setListens` cannot interleave (spec 150 R4). Null when the row is missing or
 * is not a data block.
 */
async function lockedListens(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
): Promise<{ found: boolean; spec: BlockSpec | null }> {
  const found = rows(
    await tx.execute(sql`
      select spec from sandbox_elements
      where org_id = ${ctx.tenantId} and id = ${id}::uuid and ${libraryWritable(ctx)}
      for update
    `),
  );
  return found.length === 0
    ? { found: false, spec: null }
    : { found: true, spec: specOf(found[0].spec) };
}

/**
 * Create (no `id`) or patch (with `id`) one element. The patch is a single
 * statement with `coalesce(<new>, <old>)` per field, so an omitted field keeps
 * its stored value and the row is never read-modify-written.
 */
export async function upsertElement(
  ctx: CoreCtx,
  input: SandboxElementInput,
): Promise<SandboxElement> {
  assertSize(input);
  const id = input.id === undefined ? null : requireUuid(input.id, 'id');
  const page = input.page ?? 'default';
  const result = await withOrgCore(ctx, async (tx: CoreTx) => {
    let spec = input.spec;
    if (input.listens !== undefined) {
      if (!id) throw new SandboxQueryError('listens needs the id of an existing block', 'listens');
      const locked = await lockedListens(tx, ctx, id);
      if (!locked.found) throw new SandboxQueryError('element not found', 'id', 400);
      const base = spec ?? locked.spec;
      if (!base || !isDataBlock(base)) {
        throw new SandboxQueryError(
          'only a kpi, chart, table or list block can have connections',
          'listens',
        );
      }
      spec = { ...base, listens: input.listens };
      validateListens(spec, spec.listens);
      assertSize({ ...input, spec });
    } else if (id && spec && isDataBlock(spec) && spec.listens === undefined) {
      // A spec written without `listens` keeps the stored connections (spec 150 FR-009);
      // the merged result is validated, so a connection a new dataset no longer fits is refused.
      const stored = (await lockedListens(tx, ctx, id)).spec;
      if (stored && isDataBlock(stored) && stored.listens?.length) {
        spec = { ...spec, listens: stored.listens };
        validateListens(spec, spec.listens);
        assertSize({ ...input, spec });
      }
    }
    const specJson = spec ? JSON.stringify(spec) : null;
    if (id) {
      return rows(
        await tx.execute(sql`
          update sandbox_elements set
            title = coalesce(${input.title ?? null}, title),
            html = coalesce(${input.html ?? null}, html),
            css = coalesce(${input.css ?? null}, css),
            js = coalesce(${input.js ?? null}, js),
            spec = coalesce(${specJson}::jsonb, spec),
            w = coalesce(${input.w ?? null}, w),
            h = coalesce(${input.h ?? null}, h),
            position = coalesce(${input.position ?? null}, position),
            -- only the creator shares/unshares (spec 014 FR-003)
            published = case when created_by::text = ${ctx.profileId ?? ''}
              then coalesce(${input.published ?? null}, published) else published end,
            -- a person's change clears the key that wrote the element before (spec 143 FR-010)
            ${input.writtenByKey ? sql`written_by_key = ${input.writtenByKey}::uuid,` : sql`written_by_key = null,`}
            updated_at = now()
          where org_id = ${ctx.tenantId} and id = ${id}::uuid
            and ${libraryWritable(ctx)}
          returning ${elementColumns(ctx)}
        `),
      );
    }
    if (!input.title) throw new SandboxQueryError('title is required', 'title');
    return rows(
      await tx.execute(sql`
        insert into sandbox_elements (org_id, page, title, html, css, js, spec, w, h, position, created_by, written_by_key)
        values (
          ${ctx.tenantId}, ${page}, ${input.title},
          ${input.html ?? ''}, ${input.css ?? ''}, ${input.js ?? ''}, ${specJson}::jsonb,
          ${input.w ?? 2}, ${input.h ?? 2},
          coalesce(
            ${input.position ?? null},
            (select coalesce(max(position), -1) + 1 from sandbox_elements
              where org_id = ${ctx.tenantId} and page = ${page})
          ),
          ${ctx.profileId ?? null}, ${input.writtenByKey ?? null}
        )
        returning ${elementColumns(ctx)}
      `),
    );
  });
  const row = result[0];
  if (!row) throw new SandboxQueryError('element not found', 'id', 400);
  return rowToElement(row);
}

/**
 * Replace ONLY a data block's connections (spec 150 FR-009): one transaction,
 * the row locked, the merged spec validated, `updated_at` and `written_by_key`
 * handled exactly like `upsertElement`. `[]` clears them.
 */
export async function setListens(
  ctx: CoreCtx,
  id: string,
  listens: Listens,
  writtenByKey?: string,
): Promise<SandboxElement> {
  const elementId = requireUuid(id, 'id');
  const result = await withOrgCore(ctx, async (tx: CoreTx) => {
    const { found, spec } = await lockedListens(tx, ctx, elementId);
    if (!found) throw new SandboxQueryError('element not found', 'id', 400);
    if (!spec || !isDataBlock(spec)) {
      throw new SandboxQueryError(
        'only a kpi, chart, table or list block can have connections',
        'listens',
      );
    }
    validateListens(spec, listens);
    return rows(
      await tx.execute(sql`
        update sandbox_elements set
          spec = ${listens.length ? sql`jsonb_set(spec, '{listens}', ${JSON.stringify(listens)}::jsonb)` : sql`spec - 'listens'`},
          ${writtenByKey ? sql`written_by_key = ${writtenByKey}::uuid,` : sql`written_by_key = null,`}
          updated_at = now()
        where org_id = ${ctx.tenantId} and id = ${elementId}::uuid and ${libraryWritable(ctx)}
        returning ${elementColumns(ctx)}
      `),
    );
  });
  const row = result[0];
  if (!row) throw new SandboxQueryError('element not found', 'id', 400);
  return rowToElement(row);
}

/** Non-library pages of the org with their element counts. */
export function listPages(ctx: CoreCtx): Promise<Array<{ page: string; elements: number }>> {
  return withOrgCore(ctx, async (tx: CoreTx) =>
    rows(
      await tx.execute(sql`
        select page, count(*)::int as elements from sandbox_elements
        where org_id = ${ctx.tenantId} and page <> ${LIBRARY_PAGE}
        group by page order by page
      `),
    ).map((r) => ({ page: String(r.page), elements: Number(r.elements) })),
  );
}

export async function removeElement(ctx: CoreCtx, id: string): Promise<boolean> {
  const elementId = requireUuid(id, 'id');
  const result = await withOrgCore(ctx, async (tx: CoreTx) =>
    rows(
      await tx.execute(
        sql`delete from sandbox_elements
          where org_id = ${ctx.tenantId} and id = ${elementId}::uuid and ${libraryWritable(ctx)}
          returning id`,
      ),
    ),
  );
  return result.length > 0;
}
