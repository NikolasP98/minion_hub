// Write-endpoint inventory. Spec 138 H5. Loaded only by write-inventory.test.ts so `$server` resolves.
// Conservative syntax inventory. Unknown bodies remain listed; this does not prove runtime
// authorization, resolve wrapper behavior, or expand catch-all routes into all possible URLs.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { apiWriteCapability } from '$server/services/rbac.service';
import { strip, walk } from './scan.mjs';
import { routeWriteAst } from './route-write-ast.mjs';

export const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

export type Guard =
  | 'requireOrgCapability'
  | 'requireAdmin'
  | 'assistant-principal'
  | 'server-token'
  | 'requireAuth'
  | 'requireFeature'
  | 'ctx-only'
  | 'none';

export type Entry = {
  file: string;
  methods: string[];
  guard: Guard;
  class: string;
  reason: string;
  unresolvedMethods?: string[];
};
export type Inventory = { todoCeiling: number; entries: Entry[] };
export type Found = Omit<Entry, 'class' | 'reason'>;

/** `src/routes/api/foo/[id]/(g)/bar/+server.ts` -> `/api/foo/x/bar`. */
export const urlFor = (file: string) =>
  '/' +
  path.posix
    .dirname(file)
    .replace(/^src\/routes\//, '')
    .split('/')
    .filter((s) => !/^\(.*\)$/.test(s))
    .map((s) => (/^\[.*\]$/.test(s) ? 'x' : s))
    .join('/');

export const enumerate = (root: string) =>
  walk(root, 'src/routes/api', ['+server.ts']).filter((f) => f.endsWith('/+server.ts'));

export function writeHandlers(text: string): Record<string, string | null> {
  const { source, handlers } = routeWriteAst(text);
  return Object.fromEntries(
    [...handlers].map(([method, handler]) => [
      method,
      handler ? strip(handler.getText(source)) : null,
    ]),
  );
}

function capabilityImports(source: ts.SourceFile) {
  const names = new Set<string>();
  for (const st of source.statements) {
    if (
      !ts.isImportDeclaration(st) ||
      !ts.isStringLiteral(st.moduleSpecifier) ||
      st.moduleSpecifier.text !== '$server/services/rbac.service' ||
      st.importClause?.isTypeOnly
    )
      continue;
    const named = st.importClause?.namedBindings;
    if (named && ts.isNamedImports(named))
      for (const el of named.elements)
        if (!el.isTypeOnly && (el.propertyName ?? el.name).text === 'requireOrgCapability')
          names.add(el.name.text);
  }
  return names;
}

function awaitsCapabilityFirst(
  fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  names: Set<string>,
) {
  const body = fn.body;
  if (!body || !ts.isBlock(body)) return false;
  const first = body.statements[0];
  const expression =
    first &&
    (ts.isExpressionStatement(first)
      ? first.expression
      : ts.isVariableStatement(first)
        ? first.declarationList.declarations[0]?.initializer
        : null);
  if (
    !expression ||
    !ts.isAwaitExpression(expression) ||
    !ts.isCallExpression(expression.expression)
  )
    return false;
  const target = expression.expression.expression;
  return ts.isIdentifier(target) && names.has(target.text);
}

const has = (t: string, ...names: string[]) => names.some((n) => new RegExp(`\\b${n}\\b`).test(t));

/** Strongest helper named in the file, in this precedence: requireOrgCapability, requireAdmin,
 * assistant-principal, server-token, requireAuth, requireFeature, ctx-only, none. */
export function detectGuard(text: string): Guard {
  const t = strip(text);
  if (has(t, 'requireOrgCapability')) return 'requireOrgCapability';
  if (has(t, 'requireAdmin')) return 'requireAdmin';
  if (has(t, 'requireAssistantCapability', 'resolveAssistantPrincipal'))
    return 'assistant-principal';
  if (has(t, 'requireServerToken') || /locals\.serverId/.test(t)) return 'server-token';
  if (has(t, 'requireAuth')) return 'requireAuth';
  if (has(t, 'requireFeature')) return 'requireFeature';
  if (
    has(
      t,
      'getCoreCtx',
      'requireCoreCtx',
      'getServerCtx',
      'datasetCtx',
      'requireDataset',
      'requireTenantCtx',
      'getTenantCtx',
    ) ||
    /locals\.tenantCtx/.test(t)
  )
    return 'ctx-only';
  return 'none';
}

/** Files with at least one write method that is neither prefix-gated nor calls requireOrgCapability. */
export function inventory(root: string): { found: Found[]; stats: Stats } {
  const found: Found[] = [];
  const stats: Stats = { files: 0, handlers: 0, uncoveredFiles: 0, uncoveredMethods: 0 };
  for (const file of enumerate(root)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const { handlers, source } = routeWriteAst(text);
    const methods = [...handlers.keys()].sort();
    const names = capabilityImports(source);
    if (!methods.length) continue;
    stats.files++;
    stats.handlers += methods.length;
    const url = urlFor(file);
    const unresolvedMethods: string[] = [];
    const uncovered = methods.filter((method) => {
      if (apiWriteCapability(url, method)) return false;
      const handler = handlers.get(method);
      if (!handler) {
        unresolvedMethods.push(method);
        return true;
      }
      return !awaitsCapabilityFirst(handler, names);
    });
    if (!uncovered.length) continue;
    stats.uncoveredFiles++;
    stats.uncoveredMethods += uncovered.length;
    found.push({
      file,
      methods: uncovered,
      guard: detectGuard(
        uncovered.map((method) => handlers.get(method)?.getText(source) ?? '').join('\n'),
      ),
      ...(unresolvedMethods.length ? { unresolvedMethods } : {}),
    });
  }
  return { found: found.sort((a, b) => a.file.localeCompare(b.file)), stats };
}
export type Stats = {
  files: number;
  handlers: number;
  uncoveredFiles: number;
  uncoveredMethods: number;
};

export type Violation = {
  kind: 'new' | 'stale' | 'changed' | 'todo-ceiling';
  file?: string;
  detail: string;
};

export function diffInventory(current: Found[], committed: Inventory): Violation[] {
  const v: Violation[] = [];
  const cur = new Map(current.map((e) => [e.file, e]));
  const com = new Map(committed.entries.map((e) => [e.file, e]));
  for (const [file, e] of cur) {
    const c = com.get(file);
    if (!c) v.push({ kind: 'new', file, detail: `${e.methods.join(',')} guard=${e.guard}` });
    else if (
      c.methods.join() !== e.methods.join() ||
      c.guard !== e.guard ||
      (c.unresolvedMethods ?? []).join() !== (e.unresolvedMethods ?? []).join()
    )
      v.push({
        kind: 'changed',
        file,
        detail: `committed ${c.methods.join(',')}/${c.guard}, now ${e.methods.join(',')}/${e.guard}`,
      });
  }
  for (const file of com.keys())
    if (!cur.has(file)) v.push({ kind: 'stale', file, detail: 'fully covered or gone' });
  const todo = committed.entries.filter((e) => e.class === 'todo').length;
  if (todo > committed.todoCeiling)
    v.push({
      kind: 'todo-ceiling',
      detail: `${todo} todo entries, ceiling ${committed.todoCeiling}`,
    });
  return v;
}

/** Update mode: keep class and reason of listed files, add new ones as todo, drop stale ones. */
export function mergeInventory(found: Found[], committed: Inventory): Inventory {
  const com = new Map(committed.entries.map((e) => [e.file, e]));
  const entries = found.map((f): Entry => {
    const c = com.get(f.file);
    return { ...f, class: c?.class ?? 'todo', reason: c?.reason ?? 'not yet classified' };
  });
  const todo = entries.filter((e) => e.class === 'todo').length;
  return { todoCeiling: Math.min(committed.todoCeiling, todo), entries };
}
