import type { CoreCtx } from '$server/auth/core-ctx';
import { findColumn, findDataset } from '$server/sandbox/datasets';
import { SandboxQueryError } from '$server/sandbox/query-compiler';
import { runQuery } from '$server/sandbox/sandbox.service';
import {
  preservesComponents,
  type CustomPageDocument,
  type PageCommand,
  type PageTable,
  type RowResult,
  type SavedPage,
} from '$lib/custom-pages/document';
import { commitCustomPage, loadCustomPage } from './pages.service';

export class PageCommandError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly field?: string,
  ) {
    super(code);
  }
}

function validateTable(table: PageTable, path: string): void {
  const dataset = findDataset(table.dataset);
  if (!dataset) throw new PageCommandError('invalid_dataset', 400, path + '.dataset');
  for (const name of table.columns) {
    if (!findColumn(dataset, name))
      throw new PageCommandError('invalid_column', 400, path + '.columns');
  }
  if (table.filter) {
    const col = findColumn(dataset, table.filter.column);
    if (!col || col.pii || col.type !== 'text')
      throw new PageCommandError('invalid_filter_column', 400, path + '.filter.column');
  }
}

function validateDocument(base: CustomPageDocument, draft: CustomPageDocument): void {
  if (!preservesComponents(base, draft))
    throw new PageCommandError('component_address_changed', 400, 'components');
  draft.components.forEach((component, index) => {
    if (component.kind === 'table') validateTable(component, 'components.' + index);
  });
}

export type CommandResult =
  | { kind: 'validated'; document: CustomPageDocument }
  | { kind: 'committed'; page: SavedPage }
  | { kind: 'rows'; componentId: string; value: RowResult };

export async function dispatchPageCommand(
  locals: App.Locals,
  ctx: CoreCtx,
  id: string,
  command: PageCommand,
  signal: AbortSignal,
): Promise<CommandResult> {
  signal.throwIfAborted();
  const page = await loadCustomPage(ctx, id);
  signal.throwIfAborted();
  if (!page) throw new PageCommandError('not_found', 404);
  if (page.revision !== command.revision) throw new PageCommandError('revision_conflict', 409);
  if (command.kind === 'validate' || command.kind === 'commit') {
    validateDocument(page.document, command.document);
    if (command.kind === 'validate') return { kind: 'validated', document: command.document };
    const saved = await commitCustomPage(ctx, id, command.revision, command.document);
    if (!saved) throw new PageCommandError('revision_conflict', 409);
    return { kind: 'committed', page: saved };
  }
  const tableId =
    command.kind === 'load'
      ? command.componentId
      : page.document.actions.find((a) => a.id === command.actionId)?.tableId;
  const table = page.document.components.find((c) => c.id === tableId && c.kind === 'table');
  if (!table || table.kind !== 'table') throw new PageCommandError('not_found', 404);
  validateTable(table, 'table');
  try {
    const result = await runQuery(locals, {
      dataset: table.dataset,
      select: table.columns,
      limit: 200,
    });
    signal.throwIfAborted();
    const { columns, rows, limited } = result;
    return { kind: 'rows', componentId: table.id, value: { columns, rows, limited } };
  } catch (cause) {
    if (cause instanceof SandboxQueryError) {
      if (cause.code === 'module_disabled') throw new PageCommandError('module_disabled', 404);
      if (cause.status === 403) throw new PageCommandError('dataset_forbidden', 403);
    }
    throw cause;
  }
}
