import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  ComponentA11yContract,
  ComponentDesignMeta,
} from '$lib/routes/component-design-registry';
import type { Indexer } from 'storybook/internal/types';
import { extractComponentProps, type ExtractedProp } from './component-props';

export const COMPONENT_MANIFEST_PATH = 'static/components.json';

export interface ComponentManifestEntry {
  id: string;
  import: string;
  source: string;
  summary: string;
  keywords: readonly string[];
  props: ExtractedProp[];
  variants: Readonly<Record<string, readonly string[]>>;
  states: readonly string[];
  tokenRoles: readonly string[];
  a11y: ComponentA11yContract;
  do: readonly string[];
  dont: readonly string[];
  example: string;
  replaces: readonly string[];
}

export interface ComponentManifest {
  schemaVersion: 1;
  /** Edit the registry, then run `bun run components:manifest`; never edit this file by hand. */
  generatedFrom: string;
  components: ComponentManifestEntry[];
}

export interface ManifestIssue {
  code: string;
  subject: string;
  message: string;
}

export interface StoryRef {
  /** Repository-relative path of the `*.stories.svelte` file. */
  file: string;
  /** The story's named export in the compiled CSF module (what MDX `<Canvas of>` takes). */
  exportName: string;
}

/** Story id → the file and export that render it, from the indexer Storybook uses for `*.stories.svelte`. */
export async function listStories(projectRoot: string): Promise<Map<string, StoryRef>> {
  // The preset types `experimental_indexers` as a preset field (array | function); it is a function.
  const preset = (await import('@storybook/addon-svelte-csf/preset')) as unknown as {
    experimental_indexers: (existing: Indexer[], options: object) => Promise<Indexer[]>;
  };
  const { toId, storyNameFromExport } = await import('storybook/internal/csf');
  // The preset reads only `legacyTemplate` from its options; the hub uses the v5 syntax.
  const [indexer] = await preset.experimental_indexers([], {});
  const files = readdirSync(join(projectRoot, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.stories.svelte'))
    .map((file) => join(projectRoot, 'src', file));
  const refs = new Map<string, StoryRef>();
  for (const file of files) {
    const stories = await indexer.createIndex(file, { makeTitle: (title?: string) => title ?? '' });
    for (const story of stories) {
      refs.set(toId(story.title ?? '', storyNameFromExport(story.exportName)), {
        file: relative(projectRoot, file),
        exportName: story.exportName,
      });
    }
  }
  return refs;
}

function barrelName(projectRoot: string, barrel: string, file: string): string | undefined {
  const path = join(projectRoot, barrel, 'index.ts');
  if (!existsSync(path)) return undefined;
  const pattern = new RegExp(`export \\{ default as (\\w+) \\} from '\\./${file}\\.svelte';`);
  return pattern.exec(readFileSync(path, 'utf8'))?.[1];
}

/** The import a caller should write: the package or barrel export when there is one. */
function importLine(projectRoot: string, entry: ComponentDesignMeta): string {
  const [path, named] = entry.exportPath.split('#');
  if (named) return `import { ${entry.sourceContract?.exportName ?? named} } from '${path}';`;
  const local = path.slice('$lib/'.length);
  const directory = local.slice(0, local.lastIndexOf('/'));
  const file = local.slice(directory.length + 1, -'.svelte'.length);
  const exported = barrelName(projectRoot, join('src/lib', directory), file);
  return exported
    ? `import { ${exported} } from '$lib/${directory}';`
    : `import ${file} from '${path}';`;
}

function sourcePath(entry: ComponentDesignMeta): string {
  const [path, named] = entry.exportPath.split('#');
  if (path.startsWith('$lib/')) return `src/lib/${path.slice('$lib/'.length)}`;
  return `${path}/dist/${entry.sourceContract?.exportName ?? named}.svelte`;
}

/** Every entry says what it is, how assistive technology meets it, and where to see it. */
export function validateComponentDocs(
  registry: readonly ComponentDesignMeta[],
  storyIds: ReadonlySet<string>,
): ManifestIssue[] {
  const issues: ManifestIssue[] = [];
  const issue = (code: string, subject: string, message: string) =>
    issues.push({ code, subject, message });
  for (const { codeId, docs } of registry) {
    if (!docs?.summary?.trim()) issue('docs.summary', codeId, 'Entry has no summary.');
    if (!docs?.a11y?.role?.trim() || !docs?.a11y?.name?.trim())
      issue('docs.a11y', codeId, 'Entry has no a11y role and name rule.');
    if (!docs?.example?.trim()) issue('docs.example', codeId, 'Entry has no example story.');
    else if (!storyIds.has(docs.example))
      issue('docs.example-missing', codeId, `Story ${docs.example} does not exist.`);
  }
  return issues;
}

/**
 * Registry entries merged with props generated from each component's own types. Issues name what
 * is missing (docs, a story, resolvable props); the manifest is only trustworthy without issues.
 */
export async function buildComponentManifest(
  projectRoot: string,
  registry: readonly ComponentDesignMeta[],
  storyIds?: ReadonlySet<string>,
): Promise<{ manifest: ComponentManifest; issues: ManifestIssue[] }> {
  const stories = storyIds ?? new Set((await listStories(projectRoot)).keys());
  const props = extractComponentProps(
    projectRoot,
    registry.map((entry) => ({
      codeId: entry.codeId,
      exportPath: entry.exportPath,
      exportName: entry.sourceContract?.exportName,
    })),
  );
  const issues = validateComponentDocs(registry, stories);

  const components = registry.map((entry): ComponentManifestEntry => {
    const docs = entry.docs;
    const extracted = props.get(entry.codeId);
    for (const error of extracted?.errors ?? ['props were not extracted'])
      issues.push({ code: 'props.unresolved', subject: entry.codeId, message: error });

    return {
      id: entry.codeId,
      import: importLine(projectRoot, entry),
      source: sourcePath(entry),
      summary: docs?.summary ?? '',
      keywords: docs?.keywords ?? [],
      props: extracted?.props ?? [],
      variants: entry.variants,
      states: entry.states,
      tokenRoles: entry.tokenRoles,
      a11y: docs?.a11y ?? { role: '', name: '' },
      do: docs?.do ?? [],
      dont: docs?.dont ?? [],
      example: docs?.example ?? '',
      replaces: docs?.replaces ?? [],
    };
  });

  return {
    manifest: {
      schemaVersion: 1,
      generatedFrom: 'src/lib/routes/component-design-registry.ts',
      components,
    },
    issues,
  };
}

/** What a stale committed manifest is missing, named per component, prop and variant axis. */
export function compareManifests(
  committed: ComponentManifest | undefined,
  fresh: ComponentManifest,
): ManifestIssue[] {
  const issues: ManifestIssue[] = [];
  const byId = new Map(committed?.components.map((entry) => [entry.id, entry]) ?? []);
  for (const entry of fresh.components) {
    const old = byId.get(entry.id);
    if (!old) {
      issues.push({
        code: 'manifest.entry-missing',
        subject: entry.id,
        message: 'Not in the manifest.',
      });
      continue;
    }
    const oldProps = new Map(old.props.map((prop) => [prop.name, prop]));
    for (const prop of entry.props) {
      if (!oldProps.has(prop.name))
        issues.push({
          code: 'manifest.prop-missing',
          subject: entry.id,
          message: `Prop ${prop.name} is in the source but not in the manifest.`,
        });
    }
    for (const [axis, values] of Object.entries(entry.variants)) {
      const oldValues = old.variants[axis] ?? [];
      for (const value of values.filter((value) => !oldValues.includes(value)))
        issues.push({
          code: 'manifest.variant-missing',
          subject: entry.id,
          message: `Variant ${axis}=${value} is in the registry but not in the manifest.`,
        });
    }
  }
  if (issues.length === 0 && JSON.stringify(committed) !== JSON.stringify(fresh)) {
    issues.push({
      code: 'manifest.stale',
      subject: COMPONENT_MANIFEST_PATH,
      message: 'The manifest differs from the registry and source.',
    });
  }
  return issues;
}

export function serializeManifest(manifest: ComponentManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
