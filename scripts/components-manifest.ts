/**
 * Writes static/components.json: the component registry merged with props generated from each
 * component's own types (svelte2tsx), and one Storybook docs page per entry under
 * src/lib/stories/reference/. `--check` fails when either is stale instead.
 *
 *   bun run components:manifest           # regenerate
 *   bun run components:manifest --check   # CI / test: committed file matches registry + source
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import prettier from 'prettier';
import { COMPONENT_DESIGN_REGISTRY } from '../src/lib/routes/component-design-registry';
import {
  COMPONENT_MANIFEST_PATH,
  buildComponentManifest,
  compareManifests,
  listStories,
  serializeManifest,
  type ComponentManifest,
} from '../src/server/ui-audit/component-manifest';
import {
  buildDocsPages,
  committedDocsPages,
  compareDocsPages,
} from '../src/server/ui-audit/component-docs-pages';

const root = process.cwd();
const path = join(root, COMPONENT_MANIFEST_PATH);
const stories = await listStories(root);
const { manifest, issues } = await buildComponentManifest(
  root,
  COMPONENT_DESIGN_REGISTRY,
  new Set(stories.keys()),
);
const { pages, issues: pageIssues } = await buildDocsPages(root, manifest, stories);
issues.push(...pageIssues);
const print = (list: { code: string; subject: string; message: string }[]) =>
  list.forEach((item) => console.error(`  ${item.subject}  ${item.code}  ${item.message}`));

if (issues.length) {
  console.error(`components manifest: ${issues.length} issue(s)`);
  print(issues);
  process.exit(1);
}
if (process.argv.includes('--check')) {
  const committed = existsSync(path)
    ? (JSON.parse(readFileSync(path, 'utf8')) as ComponentManifest)
    : undefined;
  const stale = [...compareManifests(committed, manifest), ...compareDocsPages(root, pages)];
  if (stale.length) {
    console.error(`${COMPONENT_MANIFEST_PATH} is stale; run \`bun run components:manifest\``);
    print(stale);
    process.exit(1);
  }
  console.log(
    `${COMPONENT_MANIFEST_PATH} and ${pages.size} docs pages are current (${manifest.components.length} components)`,
  );
} else {
  // Written in the repository's Prettier style, so CI's changed-files format check passes as is.
  const options = await prettier.resolveConfig(path);
  writeFileSync(
    path,
    await prettier.format(serializeManifest(manifest), { ...options, filepath: path }),
  );
  for (const page of committedDocsPages(root)) if (!pages.has(page)) rmSync(join(root, page));
  for (const [page, content] of pages) writeFileSync(join(root, page), content);
  console.log(
    `wrote ${COMPONENT_MANIFEST_PATH} (${manifest.components.length} components) and ${pages.size} docs pages`,
  );
}
