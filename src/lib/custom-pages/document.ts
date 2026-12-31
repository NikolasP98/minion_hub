import { z } from 'zod';

export const pageId = z.uuid();
export const pageRevision = z.number().int().min(1).max(2_147_483_646);
export const pageTitle = z.string().trim().min(1).max(80);
const portId = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const label = z.string().trim().min(1).max(120);
const column = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

const component = z.discriminatedUnion('kind', [
  z.strictObject({
    id: portId,
    kind: z.literal('select'),
    label,
    options: z.array(label).min(1).max(40),
  }),
  z.strictObject({
    id: portId,
    kind: z.literal('table'),
    label,
    dataset: z.string().min(1).max(100),
    columns: z.array(column).min(1).max(12),
    filter: z
      .strictObject({
        kind: z.literal('filterEq'),
        componentId: portId,
        column,
      })
      .optional(),
  }),
  z.strictObject({ id: portId, kind: z.literal('button'), label, actionId: portId }),
]);
const action = z.strictObject({
  id: portId,
  kind: z.literal('dataset.read'),
  tableId: portId,
});
export const documentShape = z.strictObject({
  components: z.array(component).max(16),
  actions: z.array(action).max(8),
});
export const customPageDocument = documentShape.superRefine(({ components, actions }, ctx) => {
  const issue = (path: (number | string)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  const byId = new Map(components.map((c) => [c.id, c]));
  const actionIds = new Set(actions.map((a) => a.id));
  if (byId.size !== components.length) issue(['components'], 'duplicate component id');
  if (actionIds.size !== actions.length) issue(['actions'], 'duplicate action id');
  components.forEach((c, index) => {
    const path = ['components', index];
    if (c.kind === 'select' && new Set(c.options).size !== c.options.length)
      issue([...path, 'options'], 'duplicate option');
    if (c.kind === 'button' && !actionIds.has(c.actionId))
      issue([...path, 'actionId'], 'button needs a declared action');
    if (c.kind !== 'table') return;
    if (new Set(c.columns).size !== c.columns.length)
      issue([...path, 'columns'], 'duplicate column');
    if (
      c.filter &&
      (byId.get(c.filter.componentId)?.kind !== 'select' || !c.columns.includes(c.filter.column))
    )
      issue([...path, 'filter'], 'filter needs a Select value and a displayed column');
  });
  actions.forEach((a, index) => {
    if (byId.get(a.tableId)?.kind !== 'table')
      issue(['actions', index, 'tableId'], 'action needs a Table target');
    if (!components.some((c) => c.kind === 'button' && c.actionId === a.id))
      issue(['actions', index, 'id'], 'action needs a Button binding');
  });
});

export type CustomPageDocument = z.infer<typeof customPageDocument>;
export type PageComponent = CustomPageDocument['components'][number];
export type PageTable = Extract<PageComponent, { kind: 'table' }>;
export const emptyDocument: CustomPageDocument = { components: [], actions: [] };
export const pageSummary = z.strictObject({ id: pageId, title: pageTitle, revision: pageRevision });
export const savedPage = pageSummary.extend({ document: customPageDocument });
export type SavedPage = z.infer<typeof savedPage>;
export type PageSummary = z.infer<typeof pageSummary>;

/** S1 adapters only. See meta proposal 2026-12-07-hub-custom-pages for the
 * richer typed port/action work. TODO(handoff): add more port and action kinds
 * through an independently authorized contract, not generic evaluation here. */
export const pageCommand = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('validate'),
    revision: pageRevision,
    document: customPageDocument,
  }),
  z.strictObject({
    kind: z.literal('commit'),
    revision: pageRevision,
    document: customPageDocument,
  }),
  z.strictObject({ kind: z.literal('load'), revision: pageRevision, componentId: portId }),
  z.strictObject({ kind: z.literal('invoke'), revision: pageRevision, actionId: portId }),
]);
export type PageCommand = z.infer<typeof pageCommand>;

export const rowResult = z.object({
  columns: z.array(z.object({ name: column, type: z.string() })),
  rows: z.array(z.record(z.string(), z.unknown())),
  limited: z.boolean(),
});
export type RowResult = z.infer<typeof rowResult>;

export function preservesComponents(base: CustomPageDocument, draft: CustomPageDocument): boolean {
  const kinds = new Map(draft.components.map((component) => [component.id, component.kind]));
  return base.components.every(({ id, kind }) => kinds.get(id) === kind);
}

export function filterRows(
  table: PageTable,
  rows: RowResult['rows'],
  values: Readonly<Record<string, string | undefined>>,
): RowResult['rows'] {
  const rule = table.filter;
  if (!rule || !Object.hasOwn(values, rule.componentId)) return rows;
  const current = values[rule.componentId];
  return current ? rows.filter((row) => row[rule.column] === current) : rows;
}
