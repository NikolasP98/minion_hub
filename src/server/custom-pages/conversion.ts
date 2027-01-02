import { isDeepStrictEqual } from 'node:util';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import type { ConversionPreview } from '$lib/custom-pages/conversion';
import { customPageDocument, filterRows, rowResult } from '$lib/custom-pages/document';
import { blockSpecSchema } from '$lib/sandbox/blocks/schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { SandboxQueryError } from '$server/sandbox/query-compiler';
import { listElements, runQuery } from '$server/sandbox/sandbox.service';

const catalog = 'finance.products';
const column = 'category';
const textColumns = new Set(['code', 'name', 'category', 'kind']);
const snapshotLimit = 200;
const address = (id: string) => 'block_' + id.replaceAll('-', '');

/** One exact-org Sandbox page. Refusals never read provider rows or return raw code. */
export async function previewSandboxConversion(
  locals: App.Locals,
  ctx: CoreCtx,
): Promise<ConversionPreview> {
  const elements = await listElements(ctx);
  if (!elements.length) return { kind: 'empty' };
  const manual = {
    kind: 'manual',
    blocks: elements.map(({ id, title }) => ({ id, title })),
  } as const;

  if (elements.length !== 2 || elements.some(({ html, css, js }) => html || css || js))
    return manual;
  const blocks = elements.map((element) => ({
    element,
    spec: blockSpecSchema.safeParse(element.spec).data,
  }));
  const pick = blocks.find(({ spec }) => spec?.type === 'filter');
  const grid = blocks.find(({ spec }) => spec?.type === 'table');
  const filter = pick?.spec;
  const table = grid?.spec;
  if (!pick || !grid || filter?.type !== 'filter' || table?.type !== 'table') return manual;
  const selected = filter.default;
  const source = table.source;
  const link = table.listens?.[0];
  if (
    filter.control !== 'select' ||
    filter.options?.dataset !== catalog ||
    filter.options.col !== column ||
    selected?.kind !== 'select' ||
    typeof selected.value !== 'string' ||
    table.listens?.length !== 1 ||
    link?.var !== filter.var ||
    link.col !== column ||
    source.dataset !== catalog ||
    !source.select?.includes(column) ||
    !source.select.every((name) => textColumns.has(name)) ||
    source.filters?.length ||
    source.period ||
    source.orderBy?.length ||
    table.formats ||
    table.currency
  )
    return manual;

  try {
    const snapshot = rowResult.parse(
      await runQuery(locals, {
        dataset: catalog,
        select: source.select,
        limit: snapshotLimit,
      }),
    );
    // The old table filters before applying its limit. Only show a candidate
    // when the complete snapshot fits even the old unfiltered table's bound.
    if (snapshot.limited || snapshot.rows.length > source.limit) return { kind: 'large' };
    const types = snapshot.rows.map((row) => row[column]);
    if (types.some((value) => typeof value !== 'string' || !value || value !== value.trim()))
      return manual;
    const choices = [
      ...new Set(types.filter((value): value is string => typeof value === 'string')),
    ];
    if (!choices.includes(selected.value)) return manual;
    const select = {
      kind: 'select',
      id: address(pick.element.id),
      label: pick.element.title,
      options: choices,
    } as const;
    const target = {
      kind: 'table',
      id: address(grid.element.id),
      label: grid.element.title,
      dataset: catalog,
      columns: source.select,
      filter: { kind: 'filterEq', componentId: select.id, column },
    } as const;
    const components = blocks.map(({ element }) =>
      element.id === pick.element.id ? select : target,
    );
    const document = customPageDocument.safeParse({ components, actions: [] });
    if (!document.success) return manual;

    // The supported legacy table has no other filters, order or time window.
    const original = rowResult.parse(
      await runQuery(locals, {
        dataset: catalog,
        select: source.select,
        limit: source.limit,
        where: [{ col: column, op: 'eq', value: selected.value }],
      }),
    );
    const values = { [select.id]: selected.value };
    if (!isDeepStrictEqual(original.rows, filterRows(target, snapshot.rows, values))) return manual;
    return {
      kind: 'ready',
      document: document.data,
      source: { title: grid.element.title, spec: table, rows: original },
      snapshot: { rows: snapshot, values },
    };
  } catch (cause) {
    if (cause instanceof SandboxQueryError && cause.status === 403) return { kind: 'unavailable' };
    if (isHttpError(cause) || isRedirect(cause)) throw cause;
    // A timeout or other read failure is a line on the page, not an error page.
    console.error('[custom-pages] conversion preview read failed', cause);
    return { kind: 'failed' };
  }
}
