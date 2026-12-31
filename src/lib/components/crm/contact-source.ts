import * as m from '$lib/paraglide/messages';

/** Labels the contact's creation source; unknown values retain the historic header label. */
export function contactSourceLabel(source: string): string {
  switch (source) {
    case 'manual':
      return m.crm_manual_contact();
    case 'site_contact_form':
      return m.crm_source_website_form();
    case 'booking':
      return m.crm_source_booking();
    default:
      return m.crm_harvested();
  }
}
