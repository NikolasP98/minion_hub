import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const payload = z
  .object({
    orgId: z.string().uuid(),
    viewer: z.string().uuid(),
    account: z.string().regex(/^\d+$/),
    revision: z.number().int().nonnegative(),
    redirectUri: z.string().url(),
    incumbent: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    expiresAt: z.number().int(),
    nonce: z.string().uuid(),
    family: z.literal('instagram-login'),
    operation: z.literal('connect'),
    grants: z.array(z.string()).min(1).max(3),
  })
  .strict();

export type InstagramOAuthIntent = z.infer<typeof payload>;
type StartIntent = Omit<InstagramOAuthIntent, 'nonce' | 'expiresAt' | 'family' | 'operation'>;
export const instagramOAuthLifetimeMs = 5 * 60_000;

function signature(body: string, secret: string): Buffer {
  return createHmac('sha256', secret).update('instagram-login:connect:').update(body).digest();
}

export function signInstagramOAuthIntent(
  input: StartIntent,
  secret: string,
  now = Date.now(),
): string | null {
  if (Buffer.byteLength(secret) < 32) return null;
  const state = payload.parse({
    ...input,
    family: 'instagram-login',
    operation: 'connect',
    nonce: randomUUID(),
    expiresAt: now + instagramOAuthLifetimeMs,
  });
  const body = Buffer.from(JSON.stringify(state)).toString('base64url');
  return `${body}.${signature(body, secret).toString('base64url')}`;
}

export function readInstagramOAuthIntent(
  state: string | null,
  cookie: string | undefined,
  secret: string,
  now = Date.now(),
): InstagramOAuthIntent | null {
  if (!state || state !== cookie || state.length > 2048 || Buffer.byteLength(secret) < 32)
    return null;
  const [body, supplied, extra] = state.split('.');
  if (!body || !supplied || extra !== undefined) return null;
  const expected = signature(body, secret);
  const received = Buffer.from(supplied, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(expected, received)) return null;
  try {
    const result = payload.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    return result.success && result.data.expiresAt > now ? result.data : null;
  } catch {
    return null;
  }
}
