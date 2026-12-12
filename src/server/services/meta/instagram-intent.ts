import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export type InstagramScope = Readonly<{ orgId: string; viewerScope: string }>;

const formLifetimeMs = 5 * 60_000;
const intentPayload = z.object({
  action: z.literal('socials.settings.instagram'),
  orgId: z.string().min(1),
  viewerScope: z.string().min(1),
  revision: z.number().int().min(0).max(2_147_483_647),
  expiresAt: z.number().int(),
});

function mac(body: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`instagram-preference:${body}`).digest();
}

export function createInstagramIntent(
  scope: InstagramScope,
  revision: number,
  secret: string,
  now = Date.now(),
): string | null {
  if (Buffer.byteLength(secret) < 32) return null;
  const payload = intentPayload.parse({
    ...scope,
    action: 'socials.settings.instagram',
    revision,
    expiresAt: now + formLifetimeMs,
  });
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

export function verifyInstagramIntent(
  intent: string,
  scope: InstagramScope,
  secret: string,
  now = Date.now(),
): { revision: number } | null {
  if (Buffer.byteLength(secret) < 32 || intent.length > 2048) return null;
  const parts = intent.split('.');
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;
  const expected = mac(body, secret).toString('base64url');
  if (signature.length !== expected.length || Buffer.byteLength(signature) !== expected.length) {
    return null;
  }
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;

  try {
    const claims = intentPayload.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    if (
      claims.expiresAt <= now ||
      claims.orgId !== scope.orgId ||
      claims.viewerScope !== scope.viewerScope
    ) {
      return null;
    }
    return { revision: claims.revision };
  } catch {
    return null;
  }
}
