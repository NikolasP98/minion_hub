import { formatDate } from '$lib/utils/format';

export function clinicDate(value: string) {
  return formatDate(value, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Lima' });
}
