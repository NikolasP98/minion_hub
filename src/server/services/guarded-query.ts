import { error, isHttpError, isRedirect } from '@sveltejs/kit';

/**
 * Runs gateway-route work without letting a driver error escape: drizzle's error carries the
 * SQL parameters (holder nonce, ciphertext, wrapped keys), and handleError would log them
 * (spec 204 reviews 861-m2, R2-m1). Data and constraint errors are the caller's fault (400);
 * anything else logs only its SQLSTATE and answers 503. HTTP errors pass through unchanged.
 */
export async function guarded<T>(tag: string, work: Promise<T> | (() => Promise<T>)): Promise<T> {
  try {
    return await (typeof work === 'function' ? work() : work);
  } catch (cause) {
    if (isHttpError(cause) || isRedirect(cause)) throw cause;
    const c = cause as { code?: unknown; cause?: { code?: unknown } };
    const code = String(c?.cause?.code ?? c?.code ?? '');
    if (/^2[23]/.test(code)) throw error(400, 'rejected');
    console.error(`[${tag}] query failed`, code || 'unknown');
    throw error(503, 'Unavailable');
  }
}
