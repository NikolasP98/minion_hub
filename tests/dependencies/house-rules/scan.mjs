// Pure scan + diff for the house-rules counters. Spec 138 H1.
// walk/strip follow scripts/dataset-read-baseline.mjs (which does not export them).
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { browserCallCounts } from './browser-calls.mjs';

const SKIP_DIR = /(^|\/)(node_modules|_test|fixtures|__fixtures__)$|^src\/lib\/stories$/;
const SKIP_FILE = /\.(test|spec)\./;

/** @typedef {Map<string, ReturnType<typeof browserCallCounts>>} BrowserCache */
/** @typedef {(file: string, text: string, cache: BrowserCache) => number} Matcher */
/** @typedef {Record<string, Record<string, number>>} Baseline */
/**
 * @typedef {{
 *   id: string,
 *   sentence: string,
 *   entryPoint: string,
 *   exceptions: readonly {path: string, reason: string}[]
 * } & ({kind: 'count', exts: readonly string[], match: Matcher} | {kind: 'structural'})} Rule
 */

/** @param {string} root @param {string} dir @param {readonly string[]} exts @param {string[]} [out] */
export function walk(root, dir, exts, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIR.test(rel)) walk(root, rel, exts, out);
    } else if (exts.some((x) => e.name.endsWith(x)) && !SKIP_FILE.test(e.name)) out.push(rel);
  }
  return out;
}

/** Text of every <script> block of a .svelte file. @param {string} file @param {string} text */
export function scriptText(file, text) {
  if (!file.endsWith('.svelte')) return text;
  return [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
}

/** @param {string} file @param {string} text @param {BrowserCache} cache */
function browserCounts(file, text, cache) {
  const hit = cache.get(file);
  if (hit) return hit;
  const result = browserCallCounts(file, text);
  cache.set(file, result);
  return result;
}

/** Count direct calls to browser confirm (no scope/alias resolution). @type {Matcher} */
export const countConfirm = (file, text, cache) => browserCounts(file, text, cache).confirm;

/** 1 when the file imports Modal.svelte or the name `Modal` from $lib/components/ui. @type {Matcher} */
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

/** 1 for a Svelte file with at least one raw fetch with a literal write method. @type {Matcher} */
export const sendsRawWrite = (file, text, cache) => Number(browserCounts(file, text, cache).write);

/** @param {readonly Rule[]} rules @param {string} root @returns {Baseline} */
export function scan(rules, root) {
  /** @type {Baseline} */
  const out = {};
  /** @type {BrowserCache} */
  const browserCache = new Map();
  for (const rule of rules.filter((r) => r.kind === 'count')) {
    /** @type {Record<string, number>} */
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

/** @param {Baseline} current @param {Baseline} baseline */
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
