import { defineModuleFacts } from '../sdk';

export const crmFacts = defineModuleFacts({
  id: 'crm',
  appPrefixes: ['/crm', '/clinic'],
  toggleId: 'crm',
  slots: ['crm.contact.grid'],
});
