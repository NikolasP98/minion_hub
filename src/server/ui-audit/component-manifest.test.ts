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
  listStoryIds,
  validateComponentDocs,
  type ComponentManifest,
  type ManifestIssue,
} from './component-manifest';
import { extractComponentProps } from './component-props';

const root = process.cwd();
const committed = JSON.parse(
  readFileSync(join(root, COMPONENT_MANIFEST_PATH), 'utf8'),
) as ComponentManifest;
const codes = (issues: ManifestIssue[]) => issues.map(({ code, subject }) => ({ code, subject }));

let stories: Set<string>;
let fresh: ComponentManifest;
let buildIssues: ManifestIssue[];

// One TypeScript program over every registered component: ~20 s, more under CI load.
beforeAll(async () => {
  stories = await listStoryIds(root);
  ({ manifest: fresh, issues: buildIssues } = await buildComponentManifest(
    root,
    COMPONENT_DESIGN_REGISTRY,
    stories,
  ));
}, 180_000);

describe('component manifest', () => {
  it('builds every registry entry with docs, a real story and props from source', () => {
    expect(buildIssues).toEqual([]);
    expect(fresh.components).toHaveLength(COMPONENT_DESIGN_REGISTRY.length);
  });

  it('is committed up to date (`bun run components:manifest`)', () => {
    expect(compareManifests(committed, fresh)).toEqual([]);
  });

  it('reads Dialog props from its own types, name rule included', () => {
    const dialog = fresh.components.find((entry) => entry.id === 'overlay.dialog');
    expect(dialog?.import).toBe("import { Dialog } from '$lib/components/ui/foundations';");
    expect(dialog?.props).toHaveLength(22);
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
