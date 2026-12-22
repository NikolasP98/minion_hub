import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ setHeaders }) => {
  setHeaders({ 'referrer-policy': 'no-referrer' });
  return {};
};
