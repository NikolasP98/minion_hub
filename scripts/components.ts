/**
 * Look up the hub component library from the committed static/components.json (same search as
 * the MCP tools components_search / components_get).
 *
 *   bun run components dialog        # ranked ids + summaries
 *   bun run components get overlay.dialog   # the full manifest entry as JSON
 */
import { getComponent, searchComponents } from '../src/server/ui-audit/component-search';

const [first, ...rest] = process.argv.slice(2);

if (first === 'get') {
  const entry = getComponent(rest[0] ?? '');
  if (!entry) {
    console.error(`Unknown component id: ${rest[0] ?? '(none)'}. Try: bun run components <query>`);
    process.exit(1);
  }
  console.log(JSON.stringify(entry, null, 2));
} else {
  const query = [first, ...rest].filter(Boolean).join(' ');
  if (!query) {
    console.error('usage: bun run components <query> | bun run components get <id>');
    process.exit(1);
  }
  const hits = searchComponents(query);
  if (!hits.length) console.log(`no component matches "${query}"`);
  for (const hit of hits) console.log(`${hit.id}\n  ${hit.summary}`);
}
