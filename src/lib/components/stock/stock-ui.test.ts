import { describe, it, expect } from 'vitest';
import { buildWarehouseTree, entryStatusVariant, gaugeMax, uomChoices } from './stock-ui';

describe('buildWarehouseTree', () => {
  it('orders depth-first with children indented under their parent', () => {
    const rows = [
      { id: 'a', name: 'Main', parentId: null },
      { id: 'b', name: 'Aisle 1', parentId: 'a' },
      { id: 'c', name: 'Bin 1', parentId: 'b' },
      { id: 'd', name: 'Aisle 2', parentId: 'a' },
    ];
    const tree = buildWarehouseTree(rows);
    expect(tree.map((r) => [r.id, r.depth])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
      ['d', 1],
    ]);
  });

  it('surfaces a dangling/cyclic parentId as a root instead of dropping it', () => {
    const rows = [
      { id: 'x', name: 'X', parentId: 'y' }, // y doesn't exist
      { id: 'y', name: 'Y', parentId: 'x' }, // would be a 2-cycle if both existed
    ];
    const tree = buildWarehouseTree(rows);
    expect(tree.map((r) => r.id).sort()).toEqual(['x', 'y']);
  });
});

describe('entryStatusVariant', () => {
  it('maps submitted/cancelled/draft to success/error/info', () => {
    expect(entryStatusVariant('submitted').value).toBe('success');
    expect(entryStatusVariant('cancelled').value).toBe('error');
    expect(entryStatusVariant('draft').value).toBe('info');
  });
});

describe('gaugeMax', () => {
  it('divides units by subunits when both are set (1 caja = 500ml / 10 bottles = 50ml)', () => {
    expect(gaugeMax({ uom: 'caja', unitsPerStockUom: 500, subunitsPerStockUom: 10 })).toBe(50);
  });

  it('falls back to unitsPerStockUom when subunits are not set', () => {
    expect(gaugeMax({ uom: 'caja', unitsPerStockUom: 500, subunitsPerStockUom: null })).toBe(500);
  });

  it('returns 0 when the conversion is not configured', () => {
    expect(gaugeMax({ uom: 'caja', unitsPerStockUom: null, subunitsPerStockUom: null })).toBe(0);
  });

  it('ignores non-positive subunits', () => {
    expect(gaugeMax({ uom: 'caja', unitsPerStockUom: 500, subunitsPerStockUom: 0 })).toBe(500);
  });
});

describe('uomChoices', () => {
  const lower = (list: string[]) => list.map((u) => u.toLowerCase());

  it('lists one "unidad" entry, spelled the way the org stores it', () => {
    const list = uomChoices(['unidad', 'ml']);
    expect(lower(list).filter((u) => u === 'unidad')).toHaveLength(1);
    expect(list).toContain('unidad');
    expect(list).not.toContain('Unidad');
  });

  it('offers no "units" and no case-duplicates to an org without such items', () => {
    const list = uomChoices([]);
    expect(list).not.toContain('units');
    expect(new Set(lower(list)).size).toBe(list.length);
    expect(list).toEqual(['Unidad', 'Jeringa', 'ml', 'gr', 'caja', 'sesión']);
  });

  it('trims org units and puts them before the presets they replace', () => {
    expect(uomChoices([' Jeringa ', 'ML', 'Jeringa'])).toEqual([
      'Jeringa',
      'ML',
      'Unidad',
      'gr',
      'caja',
      'sesión',
    ]);
  });

  it('keeps two spellings the org itself stores, since each is a row value', () => {
    expect(uomChoices(['unidad', 'Unidad'])).toEqual(
      expect.arrayContaining(['unidad', 'Unidad']),
    );
  });
});
