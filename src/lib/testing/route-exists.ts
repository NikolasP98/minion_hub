import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const APP = join('src/routes', '(app)');

/** Does `path` (literal segments, `*` for a [param]) name a page under src/routes/(app)?
 *  A page is a dir holding `+page.svelte`, or a redirect-only `+page.server.ts` (e.g. `/pos`). */
export function routeExists(path: string): boolean {
  let dir = APP;
  for (const seg of path.split('/').filter(Boolean)) {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    const hit =
      seg === '*'
        ? entries.find((n) => n.startsWith('[') && n.endsWith(']'))
        : entries.find((n) => n === seg);
    if (!hit) return false;
    dir = join(dir, hit);
  }
  return ['+page.svelte', '+page.server.ts'].some((f) => {
    try {
      return statSync(join(dir, f)).isFile();
    } catch {
      return false;
    }
  });
}
