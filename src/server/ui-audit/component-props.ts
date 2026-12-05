import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import ts from 'typescript';
import { svelte2tsx } from 'svelte2tsx';

/** One prop as the component's own type declares it. */
export interface ExtractedProp {
  name: string;
  type: string;
  /** `conditional`: required in some members of a union props type (for example `DialogName`). */
  required: boolean | 'conditional';
  default?: string;
  bindable?: true;
  description?: string;
}

export interface ExtractedComponentProps {
  props: ExtractedProp[];
  /** TypeScript errors inside the probe file: a non-empty list means the props are not trustworthy. */
  errors: string[];
}

/** Virtual suffix for svelte2tsx output; the hub has real `*.svelte.ts` modules, so `.svelte.ts` would collide. */
const VIRTUAL = '.__svelte2tsx.ts';
const PROBE_DIR = '__component_props_probe__';

function svelteTsx(file: string): string {
  return svelte2tsx(readFileSync(file, 'utf8'), {
    filename: file,
    isTsFile: true,
    mode: 'dts',
    version: '5',
  }).code;
}

function importLine(exportPath: string, exportName: string | undefined, index: number): string {
  if (exportPath.startsWith('$lib/')) return `import C${index} from '${exportPath}';`;
  const [pkg, named] = exportPath.split('#');
  return `import { ${exportName ?? named} as C${index} } from '${pkg}';`;
}

/** Destructured `$props()` defaults and `$bindable` markers, read from the svelte2tsx output. */
function propsPattern(code: string): Map<string, { default?: string; bindable: boolean }> {
  const output = new Map<string, { default?: string; bindable: boolean }>();
  const source = ts.createSourceFile('render.ts', code, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      /\$props\(\)/.test(node.initializer.getText(source))
    ) {
      for (const element of node.name.elements) {
        if (element.dotDotDotToken) continue;
        const name = (element.propertyName ?? element.name).getText(source);
        let initializer = element.initializer?.getText(source);
        const bindable = initializer?.startsWith('$bindable(') ?? false;
        if (bindable) initializer = initializer?.slice('$bindable('.length, -1) || undefined;
        output.set(name, { default: initializer, bindable });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return output;
}

/**
 * Short literal unions are spelled out, sorted (TypeScript orders union members by creation, which
 * an unrelated import can change); anything larger keeps its alias name.
 */
function typeText(checker: ts.TypeChecker, type: ts.Type): string {
  const flags =
    ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;
  const literal = (member: ts.Type) =>
    (member.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)) !== 0;
  if (type.isUnion() && type.types.length <= 12 && type.types.every(literal)) {
    return type.types
      .map((member) => checker.typeToString(member))
      .sort()
      .join(' | ');
  }
  return checker.typeToString(type, undefined, flags).replace(/import\("[^"]+"\)\./g, '');
}

function compilerOptions(projectRoot: string): ts.CompilerOptions {
  const configPath = join(projectRoot, 'tsconfig.json');
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, projectRoot, { noEmit: true });
  return { ...parsed.options, noEmit: true, skipLibCheck: true, sourceMap: false };
}

/**
 * Props of each component, from its own types: local `.svelte` files go through svelte2tsx (dts
 * mode), package components through their published `.svelte.d.ts`. One TypeScript program serves
 * every entry, so the result is exactly what `ComponentProps<typeof X>` gives a caller.
 */
export function extractComponentProps(
  projectRoot: string,
  entries: readonly { codeId: string; exportPath: string; exportName?: string }[],
): Map<string, ExtractedComponentProps> {
  const options = compilerOptions(projectRoot);
  const require = createRequire(join(projectRoot, 'package.json'));
  const shims = require.resolve('svelte2tsx/svelte-shims-v4.d.ts');
  const ambient = ['src/app.d.ts', '.svelte-kit/ambient.d.ts', '.svelte-kit/non-ambient.d.ts']
    .map((file) => join(projectRoot, file))
    .filter(existsSync);

  const probeFile = join(projectRoot, PROBE_DIR, 'probe.ts');
  const probe = [
    "import type { ComponentProps } from 'svelte';",
    ...entries.map((entry, index) => importLine(entry.exportPath, entry.exportName, index)),
    ...entries.map((_, index) => `export type P${index} = ComponentProps<typeof C${index}>;`),
  ].join('\n');

  const tsxCache = new Map<string, string>();
  const virtualSource = (file: string): string | undefined => {
    if (file === probeFile) return probe;
    if (!file.endsWith(VIRTUAL)) return undefined;
    const svelteFile = file.slice(0, -VIRTUAL.length);
    if (!tsxCache.has(svelteFile)) tsxCache.set(svelteFile, svelteTsx(svelteFile));
    return tsxCache.get(svelteFile);
  };

  const host = ts.createCompilerHost(options, true);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (file) => virtualSource(file) ?? readFile(file);
  host.fileExists = (file) =>
    file === probeFile || (file.endsWith(VIRTUAL) && existsSync(file.slice(0, -VIRTUAL.length)))
      ? true
      : fileExists(file);
  host.getSourceFile = (file, language) => {
    const text = host.readFile(file);
    return text === undefined ? undefined : ts.createSourceFile(file, text, language, true);
  };
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map(({ text }) => {
      if (text.endsWith('.svelte')) {
        const alias = text.startsWith('$lib/') ? join(projectRoot, 'src/lib', text.slice(5)) : text;
        const absolute = isAbsolute(alias) ? alias : resolve(dirname(containingFile), alias);
        if (existsSync(absolute) && !existsSync(`${absolute}.d.ts`)) {
          return {
            resolvedModule: { resolvedFileName: absolute + VIRTUAL, extension: ts.Extension.Ts },
          };
        }
      }
      return ts.resolveModuleName(text, containingFile, options, host);
    });

  const program = ts.createProgram([probeFile, shims, ...ambient], options, host);
  const checker = program.getTypeChecker();
  const probeSource = program.getSourceFile(probeFile);
  if (!probeSource) throw new Error('component props probe did not load');

  // Each probe line names one entry (`C<index>`), so a diagnostic maps back to its component.
  const probeLines = probe.split('\n');
  const probeErrors = ts.getPreEmitDiagnostics(program, probeSource).map((diagnostic) => {
    const line = probeSource.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line;
    return {
      index: Number(/\bC(\d+)\b/.exec(probeLines[line] ?? '')?.[1] ?? -1),
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    };
  });

  const aliases = new Map<string, ts.TypeAliasDeclaration>();
  for (const statement of probeSource.statements) {
    if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, statement);
  }

  const output = new Map<string, ExtractedComponentProps>();
  entries.forEach((entry, index) => {
    const alias = aliases.get(`P${index}`);
    const errors = probeErrors
      .filter((error) => error.index === index)
      .map((error) => error.message);
    // `declare module '*.svelte'` would silently type a missing file, so check it exists first.
    const local = entry.exportPath.startsWith('$lib/')
      ? join(projectRoot, 'src/lib', entry.exportPath.slice(5))
      : undefined;
    if (!alias || (local && !existsSync(local))) {
      output.set(entry.codeId, { props: [], errors: [`cannot resolve ${entry.exportPath}`] });
      return;
    }
    const type = checker.getTypeAtLocation(alias.name);
    const members = type.isUnion() ? type.types : [type];
    const byName = new Map<string, { symbol: ts.Symbol; requiredIn: number; seenIn: number }>();
    for (const member of members) {
      for (const symbol of checker.getPropertiesOfType(member)) {
        const current = byName.get(symbol.name) ?? { symbol, requiredIn: 0, seenIn: 0 };
        current.seenIn += 1;
        if (!(symbol.flags & ts.SymbolFlags.Optional)) current.requiredIn += 1;
        byName.set(symbol.name, current);
      }
    }
    if (byName.size === 0 && (type.flags & ts.TypeFlags.Any) !== 0) {
      errors.push('props resolved to any');
    }

    // Defaults live in the `$props()` destructuring: the svelte2tsx output for a local file, the
    // published `.svelte` next to a package's `.svelte.d.ts` (declarations carry no defaults).
    // Read the component's own file first: a shared name union (FieldName in the package FormField)
    // may declare its first props. Then the other declaring files, for a prop the component only
    // forwards (PickerCombobox's `placeholder` falls back to Combobox's default).
    const patternOf = (file: ts.SourceFile) => {
      const packageSource = file.fileName.endsWith('.svelte.d.ts')
        ? file.fileName.slice(0, -'.d.ts'.length)
        : undefined;
      return packageSource && existsSync(packageSource)
        ? propsPattern(svelteTsx(packageSource))
        : propsPattern(file.text);
    };
    const ownFile = local ? local + VIRTUAL : `/${entry.exportName}.svelte.d.ts`;
    const files = [
      ...new Set(
        [...byName.values()].flatMap(
          ({ symbol }) => symbol.declarations?.[0]?.getSourceFile() ?? [],
        ),
      ),
    ].sort((a, b) => Number(b.fileName.endsWith(ownFile)) - Number(a.fileName.endsWith(ownFile)));
    const patterns = files.map(patternOf);
    const pattern = new Map<string, { default?: string; bindable: boolean }>();
    for (const name of byName.keys()) {
      const found = patterns.map((map) => map.get(name)).filter((entry) => entry !== undefined);
      const withValue = found.find((entry) => entry.default !== undefined || entry.bindable);
      if (withValue ?? found[0]) pattern.set(name, withValue ?? found[0]!);
    }

    const props = [...byName.entries()]
      .map(([name, { symbol, requiredIn }]): ExtractedProp => {
        const required =
          requiredIn === members.length ? true : requiredIn > 0 ? ('conditional' as const) : false;
        const propType = checker.getTypeOfSymbolAtLocation(symbol, alias.name);
        const description = ts.displayPartsToString(symbol.getDocumentationComment(checker));
        const local = pattern.get(name);
        return {
          name,
          type: typeText(
            checker,
            required === true ? propType : checker.getNonNullableType(propType),
          ),
          required,
          ...(local?.default !== undefined ? { default: local.default } : {}),
          ...(local?.bindable ? { bindable: true as const } : {}),
          ...(description ? { description } : {}),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name));
    output.set(entry.codeId, { props, errors });
  });
  return output;
}
