import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { routeExists } from '$lib/testing/route-exists';

/** Links built on the server (inbox notices, stock entry documents) are stored or sent as
 *  plain strings, so nothing type-checks them against the route tree. This test does. */
const RULES = 'src/server/services/inbox/rules';
const FILES = readdirSync(RULES)
  .filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))
  .map((n) => join(RULES, n))
  .concat(
    'src/lib/components/stock/entry-document.ts',
    // Gateway routes that write inbox notices directly.
    'src/routes/api/gateway/whatsapp/claim/+server.ts',
    'src/routes/api/gateway/whatsapp/logout-alert/+server.ts',
  );

/** Path part of every `href: '…'` / `href = `…`` literal, with `${…}` → `*`. */
function hrefPaths(source: string): string[] {
  return [...source.matchAll(/\bhref\s*[:=]\s*(['"`])(.*?)\1/g)].map(
    (m) => m[2].replace(/\$\{[^}]*\}/g, '*').split('?')[0],
  );
}

const links = FILES.flatMap((file) =>
  hrefPaths(readFileSync(file, 'utf8')).map((path) => ({ file, path })),
);

describe('server-built links', () => {
  it('finds a literal href in every file that sets one', () => {
    for (const file of FILES) {
      const src = readFileSync(file, 'utf8');
      // A file that builds an href some other way would silently escape the check below.
      if (/\bhref\s*[:=]/.test(src)) expect(hrefPaths(src).length, file).toBeGreaterThan(0);
    }
    expect(links.length).toBeGreaterThanOrEqual(13);
  });

  it.each(links)('$path ($file) is a real page', ({ path }) => {
    expect(routeExists(path), `no page renders ${path}`).toBe(true);
  });
});
