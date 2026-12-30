/**
 * House-rules counters (spec 138 H1). Counts may only fall; a rise, a new file or a stale
 * baseline entry fails with the rule id and file. Refresh after lowering a count:
 *   HOUSE_RULES_UPDATE=1 bunx vitest run tests/dependencies/house-rules/house-rules.test.ts
 * Update mode rewrites baseline.json but still fails on any `raised` or `new`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SYSTEM_AUTOMATIONS } from '../../../src/lib/automations/system-automations';
import { RULES } from './rules.mjs';
import { diff, scan } from './scan.mjs';

const ROOT = process.cwd();
const BASELINE_PATH = join(ROOT, 'tests/dependencies/house-rules/baseline.json');
const knownUnlistedTicks = [
  '/api/pulse/tick', // Hub #1274 adds the unscheduled manifest entry.
  '/api/reliability/retention/tick', // The apply route already has its own entry.
];
const sorted = (o: Record<string, Record<string, number>>) =>
  Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((r) => [
        r,
        Object.fromEntries(Object.entries(o[r]).sort(([a], [b]) => a.localeCompare(b))),
      ]),
  );

const tmpRoots: string[] = [];
function fixtureRoot(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'house-rules-'));
  tmpRoots.push(root);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
}
afterAll(() => tmpRoots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function unlistedTickRoutes(root: string, manifestPaths: readonly string[]) {
  const listed = new Set(manifestPaths.map((path) => path.split('?')[0]));
  const unlisted: string[] = [];

  function walkRoutes(dir: string) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relative = `${dir}/${entry.name}`;
      if (entry.name === 'tick' && readdirSync(join(root, relative)).includes('+server.ts')) {
        const route = relative.slice('src/routes'.length).replace(/\/\([^/]*\)/g, '');
        if (!listed.has(route)) unlisted.push(route);
      }
      walkRoutes(relative);
    }
  }

  walkRoutes('src/routes/api');
  return unlisted.sort();
}

describe('house rules harness', () => {
  it('D1: a file gaining a violation is reported as new', () => {
    const root = fixtureRoot({
      'src/lib/A.svelte': '<script>function go() { if (confirm("sure?")) run(); }</script>',
      'src/lib/B.svelte': '<script>// confirm("no")\nconst x = obj.confirm("no");</script>',
    });
    const current = scan(RULES, root);
    expect(current['native-confirm']).toEqual({ 'src/lib/A.svelte': 1 });
    expect(diff(current, {})).toContainEqual({
      rule: 'native-confirm',
      file: 'src/lib/A.svelte',
      kind: 'new',
      was: 0,
      now: 1,
    });
    const raised = diff(current, { 'native-confirm': { 'src/lib/A.svelte': 0 } });
    expect(raised.map((v) => v.kind)).toEqual(['raised']);
  });

  it('counts multi-line Modal imports and raw write fetches', () => {
    const root = fixtureRoot({
      'src/lib/M.svelte':
        '<script lang="ts">\n  import {\n    Modal,\n    Button,\n  } from "$lib/components/ui";\n</script>',
      'src/lib/N.svelte': '<script>import Modal from "$lib/components/ui/Modal.svelte";</script>',
      'src/lib/Ok.svelte': '<script>import { Button } from "$lib/components/ui";</script>',
      'src/lib/F.svelte': '<script>fetch("/api/x", { method: "POST" });</script>',
    });
    const current = scan(RULES, root);
    expect(Object.keys(current['deprecated-modal']).sort()).toEqual([
      'src/lib/M.svelte',
      'src/lib/N.svelte',
    ]);
    expect(current['raw-write-fetch']).toEqual({ 'src/lib/F.svelte': 1 });
  });

  it('counts spaced browser confirmation calls in TS and inline Svelte, not text', () => {
    const root = fixtureRoot({
      'src/lib/spaced.ts': 'window.confirm ("yes");',
      'src/lib/literal.ts': 'const label = "confirm("; const rule=/confirm[(]/;',
      'src/lib/Prompt.svelte':
        '<button onclick={() => globalThis.confirm ("yes")}>confirm(</button>',
      'src/lib/OnlyText.svelte': '<p>confirm(</p>',
    });
    expect(scan(RULES, root)['native-confirm']).toEqual({
      'src/lib/spaced.ts': 1,
      'src/lib/Prompt.svelte': 1,
    });
  });

  it('only associates a raw fetch with its own literal init and measures affected files', () => {
    const root = fixtureRoot({
      'src/lib/A.svelte': `<script>
        fetch('/read'); const unrelated = {method: 'POST'};
        fetch('/read', {method: 'GET'});
      </script>`,
      'src/lib/B.svelte': `<script>
        const explanation = "fetch('/example', {method: 'DELETE'})";
      </script>`,
      'src/lib/C.svelte': `<script>
        fetch ('/write', {'method':'PATCH'});
        fetch('/another-write', {method:'POST'});
      </script>`,
      'src/lib/D.svelte': `<button onclick={() => window.fetch('/write', { method: 'DELETE' })}>Delete</button>`,
    });
    expect(scan(RULES, root)['raw-write-fetch']).toEqual({
      'src/lib/C.svelte': 1,
      'src/lib/D.svelte': 1,
    });
  });

  it('D2: a lowered count with an unchanged baseline is stale', () => {
    expect(diff({ r: { 'a.ts': 1 } }, { r: { 'a.ts': 2 } })).toEqual([
      { rule: 'r', file: 'a.ts', kind: 'stale', was: 2, now: 1 },
    ]);
    expect(diff({ r: {} }, { r: { 'a.ts': 1 } })[0].kind).toBe('stale');
  });

  it('D3: the committed tree equals the committed baseline', () => {
    const current = scan(RULES, ROOT);
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
    const bad = diff(current, baseline);
    const worse = bad.filter((v) => v.kind !== 'stale');
    if (process.env.HOUSE_RULES_UPDATE === '1' && worse.length === 0)
      writeFileSync(BASELINE_PATH, JSON.stringify(sorted(current), null, 2) + '\n');
    else
      expect(
        bad.map((v) => `${v.rule}: ${v.file} ${v.kind} (baseline ${v.was}, now ${v.now})`),
      ).toEqual([]);
    expect(worse).toEqual([]);
  }, 30_000);

  it('identifies an unlisted tick and accepts a manifest path with a query', () => {
    const root = fixtureRoot({
      'src/routes/api/listed/tick/+server.ts': '',
      'src/routes/api/new/tick/+server.ts': '',
      'src/routes/api/non-route/tick/fixture.ts': '',
    });
    expect(unlistedTickRoutes(root, ['/api/listed/tick?mode=scan'])).toEqual(['/api/new/tick']);
  });

  it('D4: the tick inventory matches the tracked manifest gaps', () => {
    const manifestPaths = SYSTEM_AUTOMATIONS.map((automation) => automation.path);
    expect(unlistedTickRoutes(ROOT, manifestPaths)).toEqual(knownUnlistedTicks);
  });
});
