import { defineModuleFacts } from '../sdk';

export const financesFacts = defineModuleFacts({
  id: 'finances',
  appPrefixes: ['/finances'],
  toggleId: 'finances',
  slots: ['finances.settings'],
});
