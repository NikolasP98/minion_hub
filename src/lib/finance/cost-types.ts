import type { CountedCost } from './closed-months';

/** A kind of cost an organization records. An empty label on a built-in id shows its translated name. */
export interface CostType {
  id: string;
  label: string;
  kind: CountedCost['kind'];
  enabled: boolean;
}

/** The most one cost can be. */
export const MAX_COST_AMOUNT = 999_999_999.99;

export const OTHER_COST_TYPE = 'other';

export const DEFAULT_COST_TYPES: readonly Readonly<CostType>[] = [
  { id: 'rent', label: '', kind: 'fixed', enabled: true },
  { id: 'salaries', label: '', kind: 'fixed', enabled: true },
  { id: 'electricity', label: '', kind: 'variable', enabled: true },
  { id: 'water', label: '', kind: 'variable', enabled: true },
  { id: OTHER_COST_TYPE, label: '', kind: 'variable', enabled: true },
];

export const isBuiltInCostType = (id: string) => DEFAULT_COST_TYPES.some((type) => type.id === id);
