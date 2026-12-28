import { describe, expect, it } from 'vitest';
import { customPageDocument, filterRows, preservesComponents } from './document';

const table = {
  id: 'products',
  kind: 'table',
  label: 'Products',
  dataset: 'finance.products',
  columns: ['code', 'category'],
  filter: { kind: 'filterEq', componentId: 'category', column: 'category' },
};
const select = { id: 'category', kind: 'select', label: 'Category', options: ['Supplies'] };

describe('custom page document', () => {
  it('accepts a genuinely blank document and a component-addressed graph', () => {
    expect(customPageDocument.parse({ components: [], actions: [] }).components).toEqual([]);
    expect(
      customPageDocument.parse({ components: [select, table], actions: [] }).components,
    ).toHaveLength(2);
  });

  it('rejects duplicate IDs, disconnected ports and executable configuration', () => {
    const parse = (components: unknown[]) =>
      customPageDocument.safeParse({ components, actions: [] }).success;
    expect(parse([select, select])).toBe(false);
    expect(parse([table])).toBe(false);
    expect(parse([{ ...select, html: '<p>not a prop</p>' }])).toBe(false);
    expect(parse([select, { ...table, filter: { ...table.filter, column: 'not_selected' } }])).toBe(
      false,
    );
  });

  it('keeps an existing address through rename but refuses removing or changing its kind', () => {
    const draft = (components: unknown[]) => customPageDocument.parse({ components, actions: [] });
    const from = draft([select]);
    expect(preservesComponents(from, draft([{ ...select, label: 'Group' }]))).toBe(true);
    expect(preservesComponents(from, draft([]))).toBe(false);
    expect(preservesComponents(from, draft([{ ...table, id: select.id, filter: undefined }]))).toBe(
      false,
    );
  });

  it('filters only the loaded rows using the addressed component, with no coercion', () => {
    const parsed = customPageDocument.parse({ components: [select, table], actions: [] });
    const component = parsed.components.find((c) => c.kind === 'table');
    if (!component) throw new Error('missing table');
    const rows = [{ category: 'Supplies' }, { category: 'Equipment' }, { category: 1 }];
    expect(filterRows(component, rows, { other: 'Supplies' })).toEqual(rows);
    expect(filterRows(component, rows, { category: 'Supplies' })).toEqual([rows[0]]);
    expect(filterRows(component, rows, { category: '1' })).toEqual([]);
  });
});
