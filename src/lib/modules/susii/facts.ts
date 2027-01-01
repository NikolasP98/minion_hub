import { defineModuleFacts } from '../sdk';

export const susiiFacts = defineModuleFacts({
  id: 'susii',
  appPrefixes: [],
  toggleId: 'susii',
  defaultOff: true,
  requires: ['finances'],
  contributions: [{ slot: 'finances.settings', id: 'susii' }],
});
