import { mount } from 'svelte';
import '$lib/../app.css';
import ConversionComparison from '$lib/components/custom-pages/ConversionComparison.svelte';
import type { ConversionPreview } from '$lib/custom-pages/conversion';

const columns = ['name', 'category'];
const rows = [
  { name: 'Desk lamp', category: 'Equipment' },
  { name: 'Pencils', category: 'Supplies' },
  { name: 'Sketch pad', category: 'Supplies' },
];
const catalog = { columns: columns.map((name) => ({ name, type: 'text' })), rows, limited: false };
const conversion: ConversionPreview = {
  kind: 'ready',
  document: {
    components: [
      { id: 'category', kind: 'select', label: 'Category', options: ['Equipment', 'Supplies'] },
      {
        id: 'products',
        kind: 'table',
        label: 'Products',
        dataset: 'finance.products',
        columns,
        filter: { kind: 'filterEq', componentId: 'category', column: 'category' },
      },
    ],
    actions: [],
  },
  source: {
    title: 'Products',
    spec: {
      v: 1,
      type: 'table',
      source: { dataset: 'finance.products', select: columns, limit: 10 },
    },
    rows: { ...catalog, rows: rows.slice(1) },
  },
  snapshot: { rows: catalog, values: { category: 'Supplies' } },
  mapping: [],
};

const target = document.querySelector('#fixture-app');
if (!target) throw new Error('Missing conversion fixture mount');
mount(ConversionComparison, { target, props: { conversion } });
