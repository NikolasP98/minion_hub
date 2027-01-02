import { beforeEach, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { SandboxQueryError } from '$server/sandbox/query-compiler';

const mocks = vi.hoisted(() => ({ listElements: vi.fn(), runQuery: vi.fn() }));
vi.mock('$server/sandbox/sandbox.service', () => mocks);

import { previewSandboxConversion } from './conversion';

const columns = ['name', 'category'];
const rows = [
  { name: 'Desk lamp', category: 'Equipment' },
  { name: 'Pencils', category: 'Supplies' },
  { name: 'Sketch pad', category: 'Supplies' },
];
const result = (list = rows) => ({
  columns: columns.map((name) => ({ name, type: 'text' })),
  rows: list,
  limited: false,
});
const elements = (limit: number) => [
  {
    id: '5102d593-7108-46af-8659-f938ede967c7',
    title: 'Category',
    spec: {
      v: 1,
      type: 'filter',
      var: 'category',
      control: 'select',
      options: { dataset: 'finance.products', col: 'category' },
      default: { kind: 'select', value: 'Supplies' },
    },
  },
  {
    id: '630b51c6-de5d-49de-a79a-1d174c68d04d',
    title: 'Products',
    spec: {
      v: 1,
      type: 'table',
      source: { dataset: 'finance.products', select: columns, limit },
      listens: [{ var: 'category', col: 'category' }],
    },
  },
];
const preview = () => previewSandboxConversion({} as App.Locals, {} as CoreCtx);

beforeEach(() => {
  mocks.listElements.mockReset();
  mocks.runQuery.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

it('shows the supported page when the whole catalog fits the old table', async () => {
  mocks.listElements.mockResolvedValue(elements(10));
  mocks.runQuery.mockResolvedValueOnce(result()).mockResolvedValueOnce(result(rows.slice(1)));
  expect(await preview()).toMatchObject({ kind: 'ready' });
});

it('names a catalog larger than the old table instead of asking for a manual review', async () => {
  mocks.listElements.mockResolvedValue(elements(2));
  mocks.runQuery.mockResolvedValueOnce(result());
  expect(await preview()).toEqual({ kind: 'large' });
  expect(mocks.runQuery).toHaveBeenCalledOnce();
});

it('turns a denied read and a failed read into lines on the page', async () => {
  mocks.listElements.mockResolvedValue(elements(10));
  mocks.runQuery.mockRejectedValueOnce(new SandboxQueryError('no', 'dataset', 403));
  expect(await preview()).toEqual({ kind: 'unavailable' });
  mocks.runQuery.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'));
  expect(await preview()).toEqual({ kind: 'failed' });
});
