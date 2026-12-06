/**
 * Markdown for one component reference page, built from a `static/components.json` entry at render
 * time. The generated `*.mdx` page beside this file only picks the entry and its example story, so a
 * registry edit + `bun run components:manifest` is the only way the page text changes.
 */
import type { ComponentManifestEntry } from '../../../server/ui-audit/component-manifest';

/** Prose from the registry: keep `code` spans, escape tags so `<dialog>` reads as text. */
function prose(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part, index) => (index % 2 ? part : part.replaceAll('<', '&lt;')))
    .join('');
}

/** A code span that survives backticks and table pipes inside it. */
function code(text: string, inTable = false): string {
  const body = inTable ? text.replaceAll('|', '\\|') : text;
  return body.includes('`') ? `\`\` ${body} \`\`` : `\`${body}\``;
}

const list = (items: readonly string[]) => items.map((item) => `- ${prose(item)}`).join('\n');

/** The component name an import line brings in: `import { Dialog } …` / `import Chart from …`. */
export function componentName(entry: Pick<ComponentManifestEntry, 'id' | 'import'>): string {
  return (
    /import\s+(?:\{\s*(\w+)\s*\}|(\w+))/.exec(entry.import)?.slice(1).find(Boolean) ?? entry.id
  );
}

/** `head` goes above the embedded example story, `body` below it. */
export function componentDoc(entry: ComponentManifestEntry): { head: string; body: string } {
  const head = [
    `# ${componentName(entry)}`,
    `${code(entry.id)} · ${prose(entry.summary)}`,
    '## Import',
    '```ts\n' + entry.import + '\n```',
    '## Example',
    `Story ${code(entry.example)}.`,
  ].join('\n\n');

  const required = (value: boolean | 'conditional') =>
    value === 'conditional' ? 'conditional' : value ? 'yes' : 'no';
  const props = entry.props.length
    ? [
        '| Prop | Type | Default | Required |',
        '| --- | --- | --- | --- |',
        ...entry.props.map(
          (prop) =>
            `| ${code(prop.name, true)}${prop.bindable ? ' (bindable)' : ''} | ${code(prop.type, true)} | ${
              prop.default === undefined ? '' : code(prop.default, true)
            } | ${required(prop.required)} |`,
        ),
      ].join('\n')
    : 'No props.';

  const axes = Object.entries(entry.variants);
  const variants = [
    axes.length
      ? axes
          .map(([axis, values]) => `- ${code(axis)}: ${values.map((v) => code(v)).join(', ')}`)
          .join('\n')
      : 'No variant axes.',
    `States: ${entry.states.map((state) => code(state)).join(', ')}.`,
  ].join('\n\n');

  const { a11y } = entry;
  const accessibility = [
    `- **Role:** ${prose(a11y.role)}`,
    `- **Name:** ${prose(a11y.name)}`,
    ...(a11y.keys?.length
      ? [`- **Keys:**\n${a11y.keys.map((key) => `  - ${prose(key)}`).join('\n')}`]
      : []),
    ...(a11y.focus ? [`- **Focus:** ${prose(a11y.focus)}`] : []),
  ].join('\n');

  const body = [
    '## Props',
    props,
    '## Variants',
    variants,
    '## Accessibility',
    accessibility,
    '## Do',
    list(entry.do),
    "## Don't",
    list(entry.dont),
    ...(entry.replaces.length ? ['## Replaces', list(entry.replaces)] : []),
    '## Source',
    `${code(entry.source)} · agents: ${code(`components_get { "id": "${entry.id}" }`)}`,
  ].join('\n\n');

  return { head, body };
}
