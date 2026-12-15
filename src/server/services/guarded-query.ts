import { error, isHttpError, isRedirect } from '@sveltejs/kit';

/**
 * Runs gateway-route work without letting a driver error escape: drizzle's error carries the
 * SQL parameters (holder nonce, ciphertext, wrapped keys), and handleError would log them
 * (spec 204 reviews 861-m2, R2-m1). Data and constraint errors are the caller's fault (400);
 * any other driver error logs only its SQLSTATE and answers 503. HTTP errors and programming
 * errors (no driver code, query or parameters) pass through unchanged.
 */
export async function guarded<T>(tag: string, work: Promise<T> | (() => Promise<T>)): Promise<T> {
  try {
    return await (typeof work === 'function' ? work() : work);
  } catch (cause) {
    if (isHttpError(cause) || isRedirect(cause)) throw cause;
    const c = cause as {
      code?: unknown;
      cause?: { code?: unknown };
      query?: unknown;
      params?: unknown;
    };
    const code = String(c?.cause?.code ?? c?.code ?? '');
    // Review R3-n1: a programming error (no driver code, no query or parameters) carries no
    // query data; rethrow it unchanged so handleError keeps its stack.
    if (!code && c?.query === undefined && c?.params === undefined) throw cause;
    if (/^2[23]/.test(code)) throw error(400, 'rejected');
    console.error(`[${tag}] query failed`, code || 'unknown');
    throw error(503, 'Unavailable');
  }
}
