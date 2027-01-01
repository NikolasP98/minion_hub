/** PostgreSQL unique-violation classifier shared without a service-barrel cycle.
 *  Drizzle wraps the driver error, so the code can sit on `cause`. */
export function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } | null } | null | undefined;
  return e?.code === '23505' || e?.cause?.code === '23505';
}
