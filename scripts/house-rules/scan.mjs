// Pure scan + diff for the house-rules counters. Spec 138 H1.
// walk/strip follow scripts/dataset-read-baseline.mjs (which does not export them).
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { browserCallCounts } from './browser-calls.mjs';
import { routeWriteAst } from './route-write-ast.mjs';

const SKIP_DIR = /(^|\/)(node_modules|_test|fixtures|__fixtures__)$|^src\/lib\/stories$/;
const SKIP_FILE = /\.(test|spec)\./;

export function walk(root, dir, exts, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIR.test(rel)) walk(root, rel, exts, out);
    } else if (exts.some((x) => e.name.endsWith(x)) && !SKIP_FILE.test(e.name)) out.push(rel);
  }
  return out;
}

// shortcut: `//` inside a string literal other than after `:` is stripped; upgrade if a counter misreads.
export const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Text of every <script> block of a .svelte file; the whole text for other files. */
export function scriptText(file, text) {
  if (!file.endsWith('.svelte')) return text;
  return [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
}

function browserCounts(file, text, cache) {
  const hit = cache?.get(file);
  if (hit) return hit;
  const result = browserCallCounts(file, text);
  cache?.set(file, result);
  return result;
}

/** Count direct calls to browser confirm (no scope/alias resolution). */
export const countConfirm = (file, text, cache) => browserCounts(file, text, cache).confirm;

/** 1 when the file imports Modal.svelte or the name `Modal` from $lib/components/ui. */
export const importsDeprecatedModal = (file, text) => {
  const sf = ts.createSourceFile('x.ts', scriptText(file, text), ts.ScriptTarget.ES2022);
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    if (/(^|\/)Modal\.svelte$/.test(spec)) return 1;
    if (/^\$lib\/components\/ui(\/index(\.ts)?)?$/.test(spec)) {
      const named = st.importClause?.namedBindings;
      if (named && ts.isNamedImports(named))
        if (named.elements.some((el) => (el.propertyName ?? el.name).text === 'Modal')) return 1;
    }
  }
  return 0;
};

/** 1 for a Svelte file with at least one raw fetch with a literal write method. */
export const sendsRawWrite = (file, text, cache) => Number(browserCounts(file, text, cache).write);

const API_SERVER = /^src\/routes\/api\/.*\/\+server\.ts$/;
function anyNode(node, predicate) {
  if (predicate(node)) return true;
  return ts.forEachChild(node, (child) => (anyNode(child, predicate) ? true : undefined)) ?? false;
}

/** Count exported local write handlers that call request.json directly. */
export const rawRequestJson = (file, text) => {
  if (!API_SERVER.test(file)) return 0;
  const { handlers } = routeWriteAst(text);
  let count = 0;
  for (const handler of handlers.values()) {
    if (
      handler &&
      anyNode(handler, (node) => {
        if (
          !ts.isCallExpression(node) ||
          !ts.isPropertyAccessExpression(node.expression) ||
          node.expression.name.text !== 'json'
        )
          return false;
        const request = node.expression.expression;
        return (
          (ts.isIdentifier(request) && request.text === 'request') ||
          (ts.isPropertyAccessExpression(request) && request.name.text === 'request')
        );
      })
    )
      count++;
  }
  return count;
};

/** Count direct throw error(401) guards under a negated identifier condition. */
export const countHand401 = (text) => {
  let count = 0;
  const visit = (node) => {
    if (
      ts.isIfStatement(node) &&
      ts.isPrefixUnaryExpression(node.expression) &&
      node.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isIdentifier(node.expression.operand)
    ) {
      const then = node.thenStatement;
      for (const statement of ts.isBlock(then) ? then.statements : [then]) {
        if (!ts.isThrowStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
        const call = statement.expression;
        const status = call.arguments[0];
        if (
          ts.isIdentifier(call.expression) &&
          call.expression.text === 'error' &&
          status &&
          ts.isNumericLiteral(status) &&
          Number(status.text) === 401
        )
          count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('route.ts', text, ts.ScriptTarget.ES2022));
  return count;
};

/** { ruleId: { file: n } } for the counted rules; files with 0 are omitted. */
export function scan(rules, root) {
  const out = {};
  const browserCache = new Map();
  for (const rule of rules.filter((r) => r.kind === 'count')) {
    const counts = (out[rule.id] = {});
    const skip = new Set(rule.exceptions.map((e) => e.path));
    for (const file of walk(root, 'src', rule.exts)) {
      if (skip.has(file)) continue;
      const n = rule.match(file, fs.readFileSync(path.join(root, file), 'utf8'), browserCache);
      if (n > 0) counts[file] = n;
    }
  }
  return out;
}

/** Violations of the ratchet: raised, new (absent from baseline), stale (baseline too high). */
export function diff(current, baseline) {
  const v = [];
  for (const rule of new Set([...Object.keys(current), ...Object.keys(baseline)])) {
    const cur = current[rule] ?? {};
    const base = baseline[rule] ?? {};
    for (const file of new Set([...Object.keys(cur), ...Object.keys(base)])) {
      const now = cur[file] ?? 0;
      const was = base[file];
      if (was === undefined) v.push({ rule, file, kind: 'new', was: 0, now });
      else if (now > was) v.push({ rule, file, kind: 'raised', was, now });
      else if (now < was) v.push({ rule, file, kind: 'stale', was, now });
    }
  }
  return v;
}

const literalProperty = (obj, name) =>
  obj.properties.findLast(
    (p) =>
      ts.isPropertyAssignment(p) &&
      p.name &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      p.name.text === name,
  )?.initializer;

/** Count direct json calls with an error literal or a coded refusal literal in route sources. */
export const handbuiltErrorBody = (file, text) => {
  if (!file.startsWith('src/routes/')) return 0;
  let count = 0;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'json'
    ) {
      const [body, init] = node.arguments;
      if (body && ts.isObjectLiteralExpression(body)) {
        const propertyNames = new Set(
          body.properties.map((p) =>
            p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null,
          ),
        );
        const status =
          init && ts.isObjectLiteralExpression(init) ? literalProperty(init, 'status') : undefined;
        const failure =
          literalProperty(body, 'ok')?.kind === ts.SyntaxKind.FalseKeyword ||
          (status && ts.isNumericLiteral(status) && Number(status.text) >= 400);
        if (propertyNames.has('error') || (propertyNames.has('code') && failure)) count++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022));
  return count;
};

/** 1 for a service file with an import declaration from @sveltejs/kit. */
export const kitInService = (file, text) => {
  if (!file.startsWith('src/server/services/')) return 0;
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.ES2022);
  return sf.statements.some(
    (st) =>
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.moduleSpecifier.text === '@sveltejs/kit',
  )
    ? 1
    : 0;
};

/** Count of inline `error(403, '… module disabled')` calls; a disabled module answers 404 via requireModuleEnabled. */
export const inlineModule403 = (_file, text) =>
  (strip(text).match(/error\(403,\s*['"][^'"]*module disabled/g) ?? []).length;
