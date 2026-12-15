import ts from 'typescript';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** @typedef {ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression} Handler */

/** Enumerate direct and named local/external write exports without resolving cross-file bodies.
 * @param {string} text
 * @returns {{source: ts.SourceFile, handlers: Map<string, Handler | null>}}
 */
export function routeWriteAst(text) {
  const source = ts.createSourceFile('route.ts', text, ts.ScriptTarget.ES2022, true);
  /** @type {Map<string, ts.Node>} */
  const locals = new Map();
  for (const st of source.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) locals.set(st.name.text, st);
    if (ts.isVariableStatement(st))
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer) locals.set(d.name.text, d.initializer);
  }

  /** @param {ts.Node|undefined} input @param {Set<string>} seen @returns {Handler | null} */
  const resolve = (input, seen = new Set()) => {
    if (!input) return null;
    if (
      ts.isParenthesizedExpression(input) ||
      ts.isAsExpression(input) ||
      ts.isSatisfiesExpression(input) ||
      ts.isNonNullExpression(input)
    )
      return resolve(input.expression, seen);
    if (ts.isIdentifier(input) && !seen.has(input.text)) {
      seen.add(input.text);
      return resolve(locals.get(input.text), seen);
    }
    if (
      (ts.isArrowFunction(input) ||
        ts.isFunctionExpression(input) ||
        ts.isFunctionDeclaration(input)) &&
      input.body
    )
      return input;
    return null;
  };

  /** @type {Map<string, Handler|null>} */
  const handlers = new Map();
  /** @param {string} name @param {ts.Node|undefined} [node] */
  const record = (name, node) => {
    if (WRITE_METHODS.has(name)) handlers.set(name, resolve(node));
  };
  for (const st of source.statements) {
    const exported =
      ts.canHaveModifiers(st) &&
      ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(st) && exported && st.name) record(st.name.text, st);
    if (ts.isVariableStatement(st) && exported)
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name)) record(d.name.text, d.initializer);
    if (
      ts.isExportDeclaration(st) &&
      !st.isTypeOnly &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    )
      for (const el of st.exportClause.elements)
        if (!el.isTypeOnly)
          record(el.name.text, st.moduleSpecifier ? undefined : (el.propertyName ?? el.name));
  }
  return { source, handlers };
}
