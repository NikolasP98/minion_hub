/** Input and documentary timestamps use the source application's fixed Peru offset. */
export function clinicLocalIso(instant: string) {
  return new Date(Date.parse(instant) - 5 * 3600_000).toISOString();
}

/** HTML form controls submit decimal amounts. The underlying balance stays in cents. */
export function centsInputValue(cents: number) {
  const units = Math.trunc(cents / 100);
  return `${units}.${String(cents % 100).padStart(2, '0')}`;
}
