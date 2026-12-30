import { stockCountRelationships } from '$lib/stock/physical-count-contracts';
import { defineModuleFacts } from '../sdk';

/** Stock availability facts — label-free so `MODULE_MANIFEST` can import them (see `ModuleFacts`). */
export const stockFacts = defineModuleFacts({
  id: 'stock',
  relationships: stockCountRelationships,
  appPrefixes: ['/stock'],
  toggleId: 'stock',
  kinds: ['business'],
});
