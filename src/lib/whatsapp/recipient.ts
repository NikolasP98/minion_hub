/**
 * A New-chat number (spec 168 FR-09) in international form, as `+<8–15 digits>`, or null.
 * Only `+`, digits, spaces, dots, dashes and parentheses are allowed, and a parenthesised
 * trunk zero `(0)` is refused: stripping either to digits would send to a different real
 * number (`+44 (0)7700 900123` → `+4407700900123`). Shared by the page and the send route.
 */
// TODO(handoff): a trunk zero typed without parentheses (`+44 07700 900123`) still becomes
// `+4407700900123`; no per-country table. The page shows the result before the first send.
// Pointer: minion-meta proposals/2026-12-10-whatsapp-page-s1-open-ends.md §7.
export function parseWhatsAppRecipient(raw: string): string | null {
  const t = raw.trim();
  if (!/^\+[\d\s().-]+$/.test(t) || /\(\s*0\s*\)/.test(t)) return null;
  const digits = t.replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? `+${digits}` : null;
}
