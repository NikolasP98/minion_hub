import { afterEach, describe, expect, it } from 'vitest';
import { setLanguageTag } from '$lib/paraglide/runtime';
import { contactSourceLabel } from './contact-source';

describe('contact source labels', () => {
  afterEach(() => setLanguageTag(() => 'en'));
  it.each([
    ['es', 'manual', 'Contacto manual'],
    ['es', 'harvested', 'Importado de mensajes'],
    ['es', 'site_contact_form', 'Formulario del sitio web'],
    ['es', 'booking', 'Reserva'],
    ['es', 'unknown', 'Importado de mensajes'],
    ['en', 'site_contact_form', 'Website form'],
    ['en', 'booking', 'Booking'],
  ] as const)('labels %s %s', (language, source, expected) => {
    setLanguageTag(() => language);
    expect(contactSourceLabel(source)).toBe(expected);
  });
});
