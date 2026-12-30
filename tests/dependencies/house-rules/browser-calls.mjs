// Syntactic ratchets: no name/alias resolution or runtime inference.
import { parse } from 'svelte/compiler';
import ts from 'typescript';

const WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i;
/** @param {string} name */
const isGlobal = (name) => name === 'window' || name === 'globalThis';

/** @param {string} file @param {string} text */
export function browserCallCounts(file, text) {
  let confirm = 0;
  let write = false;
  /** @type {(name: string | undefined, method?: unknown) => void} */
  const count = (name, method) => {
    if (name === 'confirm') confirm++;
    if (name === 'fetch' && typeof method === 'string' && WRITE_METHOD.test(method)) write = true;
  };

  if (file.endsWith('.svelte')) {
    // Template expressions are code. Text, quoted attributes, comments, and
    // style nodes are not. The Svelte parser makes the distinction for us.
    /** @param {unknown} node */
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if ('type' in node && node.type === 'CallExpression') {
        const call = /** @type {import('estree').CallExpression} */ (node);
        const c = call.callee;
        const name =
          c.type === 'Identifier'
            ? c.name
            : c.type === 'MemberExpression' &&
                !c.computed &&
                c.property.type === 'Identifier' &&
                c.object.type === 'Identifier' &&
                isGlobal(c.object.name)
              ? c.property.name
              : undefined;
        const init = call.arguments[1];
        const methodProperty =
          init?.type === 'ObjectExpression'
            ? init.properties.findLast(
                (p) =>
                  p.type === 'Property' &&
                  !p.computed &&
                  ((p.key.type === 'Identifier' && p.key.name === 'method') ||
                    (p.key.type === 'Literal' && p.key.value === 'method')),
              )
            : undefined;
        const method = methodProperty?.type === 'Property' ? methodProperty.value : undefined;
        count(name, method?.type === 'Literal' ? method.value : undefined);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    };
    visit(parse(text, { filename: file, modern: true }));
  } else {
    /** @param {ts.Node} node */
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const c = node.expression;
        const name = ts.isIdentifier(c)
          ? c.text
          : ts.isPropertyAccessExpression(c) &&
              ts.isIdentifier(c.expression) &&
              isGlobal(c.expression.text)
            ? c.name.text
            : undefined;
        count(name);
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022));
  }
  return { confirm, write };
}
