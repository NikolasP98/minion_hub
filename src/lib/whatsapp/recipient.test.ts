import { describe, expect, it } from 'vitest';
import { parseWhatsAppRecipient } from './recipient';

describe('parseWhatsAppRecipient (spec 168 FR-09, review M3)', () => {
  it('accepts a number in international form with common separators', () => {
    expect(parseWhatsAppRecipient('+51 987 654 321')).toBe('+51987654321');
    expect(parseWhatsAppRecipient(' +1 (415) 555-0100 ')).toBe('+14155550100');
    expect(parseWhatsAppRecipient('+44 7700.900123')).toBe('+447700900123');
  });
  it('refuses a parenthesised trunk zero, which would reach a different number', () => {
    expect(parseWhatsAppRecipient('+44 (0)7700 900123')).toBeNull();
    expect(parseWhatsAppRecipient('+44 ( 0 ) 7700 900123')).toBeNull();
  });
  it('refuses letters or any other text', () => {
    expect(parseWhatsAppRecipient('+51 987 654 321 (casa 2)')).toBeNull();
    expect(parseWhatsAppRecipient('+51 987 654 321 ext 2')).toBeNull();
    expect(parseWhatsAppRecipient('+51/987654321')).toBeNull();
  });
  it('requires the leading + and 8–15 digits', () => {
    expect(parseWhatsAppRecipient('987654321')).toBeNull();
    expect(parseWhatsAppRecipient('+1234567')).toBeNull();
    expect(parseWhatsAppRecipient('+1234567890123456')).toBeNull();
  });
});
