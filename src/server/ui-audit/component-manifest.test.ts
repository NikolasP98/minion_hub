import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  COMPONENT_DESIGN_REGISTRY,
  type ComponentDesignMeta,
} from '$lib/routes/component-design-registry';
import {
  COMPONENT_MANIFEST_PATH,
  buildComponentManifest,
  compareManifests,
  listStories,
  validateComponentDocs,
  type ComponentManifest,
  type ManifestIssue,
  type StoryRef,
} from './component-manifest';
import { buildDocsPages, compareDocsPages, docsPagePath } from './component-docs-pages';
import { extractComponentProps } from './component-props';

const root = process.cwd();
const committed = JSON.parse(
  readFileSync(join(root, COMPONENT_MANIFEST_PATH), 'utf8'),
) as ComponentManifest;
const codes = (issues: ManifestIssue[]) => issues.map(({ code, subject }) => ({ code, subject }));

let stories: Set<string>;
let storyRefs: Map<string, StoryRef>;
let fresh: ComponentManifest;
let buildIssues: ManifestIssue[];
let pages: Map<string, string>;

// One TypeScript program over every registered component: ~20 s, more under CI load.
beforeAll(async () => {
  storyRefs = await listStories(root);
  stories = new Set(storyRefs.keys());
  ({ manifest: fresh, issues: buildIssues } = await buildComponentManifest(
    root,
    COMPONENT_DESIGN_REGISTRY,
    stories,
  ));
  const docs = await buildDocsPages(root, fresh, storyRefs);
  pages = docs.pages;
  buildIssues.push(...docs.issues);
}, 180_000);

describe('component manifest', () => {
  it('builds every registry entry with docs, a real story and props from source', () => {
    expect(buildIssues).toEqual([]);
    expect(fresh.components).toHaveLength(COMPONENT_DESIGN_REGISTRY.length);
  });

  it('is committed up to date (`bun run components:manifest`)', () => {
    expect(compareManifests(committed, fresh)).toEqual([]);
  });

  it('has a current Storybook docs page for every entry and no page without one', () => {
    expect(pages.size).toBe(fresh.components.length);
    expect(compareDocsPages(root, pages)).toEqual([]);
  });

  it('fails a missing, stale or left-over docs page', async () => {
    const scratch = structuredClone(fresh);
    const dialog = scratch.components.find((entry) => entry.id === 'overlay.dialog')!;
    scratch.components.push({ ...dialog, id: 'scratch.entry' });
    scratch.components = scratch.components.filter((entry) => entry.id !== 'overlay.sheet');
    const { pages: scratchPages } = await buildDocsPages(root, scratch, storyRefs);
    scratchPages.set(docsPagePath('overlay.dialog'), 'edited by hand');
    expect(codes(compareDocsPages(root, scratchPages))).toEqual([
      { code: 'docs.page-stale', subject: docsPagePath('overlay.dialog') },
      { code: 'docs.page-missing', subject: docsPagePath('scratch.entry') },
      { code: 'docs.page-orphan', subject: docsPagePath('overlay.sheet') },
    ]);
  });

  it('reads Dialog props from its own types, name rule included', () => {
    const dialog = fresh.components.find((entry) => entry.id === 'overlay.dialog');
    expect(dialog?.import).toBe("import { Dialog } from '$lib/components/ui/foundations';");
    expect(dialog?.props).toHaveLength(23);
    expect(dialog?.props.find((prop) => prop.name === 'fallbackFocus')).toMatchObject({
      type: 'string',
      required: false,
    });
    expect(dialog?.props.find((prop) => prop.name === 'title')?.required).toBe('conditional');
    expect(dialog?.props.find((prop) => prop.name === 'open')).toMatchObject({
      default: 'false',
      bindable: true,
    });
    expect(dialog?.props.find((prop) => prop.name === 'role')?.type).toBe(
      '"alertdialog" | "dialog"',
    );
  });

  it('reads package components from their published declarations, defaults included', () => {
    const button = fresh.components.find((entry) => entry.id === 'primitive.button');
    expect(button?.import).toBe("import { Button } from '@minion-stack/ui';");
    expect(button?.props.find((prop) => prop.name === 'variant')).toMatchObject({
      default: "'secondary'",
      required: false,
    });
  });

  it('reads defaults from the component file even when a shared name union declares props first', () => {
    // FieldName lives in the package FormField; Input's own defaults must still win (S4b).
    const input = fresh.components.find((entry) => entry.id === 'primitive.input');
    const prop = (name: string) => input?.props.find((item) => item.name === name);
    expect(prop('value')).toMatchObject({ default: "''", bindable: true });
    expect(prop('size')).toMatchObject({ default: "'md'" });
    expect(prop('ariaLabel')).toMatchObject({ required: 'conditional' });
    // A forwarded prop still reports the default it falls back to (PickerCombobox ← Combobox).
    const picker = fresh.components.find((entry) => entry.id === 'form.picker-combobox');
    expect(picker?.props.find((item) => item.name === 'placeholder')?.default).toBe("'Search…'");
  });

  it('fails an entry without summary, a11y or example, or naming a missing story', () => {
    const dialog = COMPONENT_DESIGN_REGISTRY.find((entry) => entry.codeId === 'overlay.dialog')!;
    const broken: ComponentDesignMeta[] = [
      { ...dialog, codeId: 'no.summary', docs: { ...dialog.docs, summary: ' ' } },
      { ...dialog, codeId: 'no.a11y', docs: { ...dialog.docs, a11y: { role: '', name: '' } } },
      { ...dialog, codeId: 'no.example', docs: { ...dialog.docs, example: '' } },
      { ...dialog, codeId: 'bad.example', docs: { ...dialog.docs, example: 'atoms-nope--gone' } },
    ];
    expect(codes(validateComponentDocs(broken, stories))).toEqual([
      { code: 'docs.summary', subject: 'no.summary' },
      { code: 'docs.a11y', subject: 'no.a11y' },
      { code: 'docs.example', subject: 'no.example' },
      { code: 'docs.example-missing', subject: 'bad.example' },
    ]);
  });

  it('fails when a source prop or a registry variant is missing from the manifest', () => {
    const stale = structuredClone(committed);
    const dialog = stale.components.find((entry) => entry.id === 'overlay.dialog')!;
    dialog.props = dialog.props.filter((prop) => prop.name !== 'dirty');
    dialog.variants = { ...dialog.variants, size: ['sm', 'md', 'lg'] };
    expect(codes(compareManifests(stale, fresh))).toEqual([
      { code: 'manifest.prop-missing', subject: 'overlay.dialog' },
      { code: 'manifest.variant-missing', subject: 'overlay.dialog' },
    ]);
  });

  it('reports a component it cannot resolve instead of inventing props', () => {
    const result = extractComponentProps(root, [
      { codeId: 'missing.file', exportPath: '$lib/components/ui/DoesNotExist.svelte' },
      { codeId: 'missing.export', exportPath: '@minion-stack/ui#Nope', exportName: 'Nope' },
    ]);
    expect(result.get('missing.file')?.errors).not.toEqual([]);
    expect(result.get('missing.export')?.errors).not.toEqual([]);
  }, 60_000);
});

// Every value a component barrel exports is either a registered component or named below.
const BARRELS = [
  'src/lib/components/ui',
  'src/lib/components/ui/foundations',
  'src/lib/components/ai',
];
/** Helpers and constants exported next to the components; never a `.svelte` file. */
const NOT_COMPONENTS = new Set([
  'iconSizes', // ui: icon size scale
  'LAYER_TIERS', // foundations: the tier names layout.layer takes
  'portal', // foundations: the action behind layout.portal
  'clampWindowRect', // foundations: window geometry math for overlay.draggable-window
  'moveWindowBy',
  'resizeWindowBy',
  'voiceFaceState', // ai: state mappers for ai.orb-face
  'chatFaceState',
  'EXPRESSIONS',
  'turnSources', // ai: builds ai.sources' list
]);
/** Hub compatibility adapters over `@minion-stack/ui` (see ui/index.ts); the shared entry documents them. */
const ADAPTERS: Record<string, string> = {
  Spinner: 'feedback.spinner',
  Skeleton: 'feedback.skeleton',
  Select: 'primitive.select',
  Toggle: 'primitive.toggle',
};

/** `export { … } from '…'` value exports of a barrel, as the registry `exportPath` they resolve to. */
function barrelExports(barrel: string): { name: string; target: string; svelte: boolean }[] {
  const source = readFileSync(join(root, barrel, 'index.ts'), 'utf8');
  const output: { name: string; target: string; svelte: boolean }[] = [];
  for (const [, list, from] of source.matchAll(/export\s+\{([^}]*)\}\s+from\s+'([^']+)'/g)) {
    for (const item of list.split(',').map((part) => part.trim())) {
      if (!item || item.startsWith('type ')) continue;
      const name = item.split(/\s+as\s+/).pop()!;
      const svelte = from.endsWith('.svelte');
      const target = from.startsWith('.')
        ? `$lib/${barrel.slice('src/lib/'.length)}/${from.slice(2)}`
        : `${from}#${name}`;
      output.push({ name, target, svelte });
    }
  }
  return output;
}

function unregisteredExports(registry: readonly ComponentDesignMeta[]): string[] {
  const registered = new Set(registry.map((entry) => entry.exportPath));
  return BARRELS.flatMap((barrel) =>
    barrelExports(barrel)
      .filter(
        ({ name, target }) =>
          !registered.has(target) && !NOT_COMPONENTS.has(name) && !(name in ADAPTERS),
      )
      .map(({ name }) => `${barrel}: ${name}`),
  );
}

describe('component barrel coverage', () => {
  it('registers every component the ui, foundations and ai barrels export', () => {
    expect(unregisteredExports(COMPONENT_DESIGN_REGISTRY)).toEqual([]);
  });

  it('names an unregistered export', () => {
    const without = COMPONENT_DESIGN_REGISTRY.filter((entry) => entry.codeId !== 'form.combobox');
    expect(unregisteredExports(without)).toEqual(['src/lib/components/ui: Combobox']);
  });

  it('keeps the allow-lists honest: helpers are exported and not components, adapters point at entries', () => {
    const exported = BARRELS.flatMap(barrelExports);
    for (const name of NOT_COMPONENTS)
      expect(exported.find((entry) => entry.name === name)).toMatchObject({ svelte: false });
    for (const [name, codeId] of Object.entries(ADAPTERS)) {
      expect(exported.find((entry) => entry.name === name)).toMatchObject({ svelte: true });
      expect(COMPONENT_DESIGN_REGISTRY.some((entry) => entry.codeId === codeId)).toBe(true);
    }
  });
});
