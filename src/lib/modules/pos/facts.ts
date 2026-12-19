import { defineModuleFacts } from '../sdk';

export const posFacts = defineModuleFacts({
  id: 'pos',
  appPrefixes: ['/pos'],
  toggleId: 'pos',
  kinds: ['business'],
  contributions: [{ slot: 'crm.contact.grid', id: 'offers' }],
});
