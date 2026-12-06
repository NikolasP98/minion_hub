import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { componentTools } from '$server/mcp/component-tools';
import { COMPONENTS, getComponent, searchComponents } from './component-search';
import { docsPageId } from './component-docs-pages';

describe('component search (AI-ready S2)', () => {
  it('ranks overlay.dialog first for "dialog"', () => {
    const hits = searchComponents('dialog');
    expect(hits[0]).toEqual({
      id: 'overlay.dialog',
      summary: getComponent('overlay.dialog')!.summary,
    });
    expect(hits.map((h) => h.id)).toContain('overlay.confirm-dialog');
  });

  it('matches keywords and is empty for blank or unmatched queries', () => {
    expect(searchComponents('modal')[0]!.id).toBe('overlay.dialog');
    expect(searchComponents('   ')).toEqual([]);
    expect(searchComponents('zzzqqq')).toEqual([]);
    expect(searchComponents('a', 3).length).toBeLessThanOrEqual(3);
  });

  it('get returns the full manifest entry, undefined for an unknown id', () => {
    expect(getComponent('overlay.dialog')).toBe(COMPONENTS.find((c) => c.id === 'overlay.dialog'));
    expect(getComponent('overlay.nope')).toBeUndefined();
  });

  it('the tools refuse bad arguments with a sentence the model can act on', async () => {
    const [search, get] = componentTools;
    await expect(search!.call({}, undefined)).rejects.toThrow('query is required');
    await expect(get!.call({ id: 'x' }, undefined)).rejects.toThrow('Unknown component id: x');
    expect(await get!.call({ id: 'overlay.dialog' }, undefined)).toMatchObject({
      id: 'overlay.dialog',
    });
  });

  it('llms.txt names both tools, the CLI, /components.json and a real docs page URL', () => {
    const text = readFileSync('static/llms.txt', 'utf8');
    for (const needle of [
      'components_search',
      'components_get',
      'bun run components',
      '/components.json',
      `?path=/docs/${docsPageId('overlay.dialog')}`,
    ])
      expect(text).toContain(needle);
  });
});
