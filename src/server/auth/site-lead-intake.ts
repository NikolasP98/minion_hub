import { timingSafeEqual } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { z } from 'zod';

const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const orgIdSchema = z.uuid();

export function siteLeadIntakeConfig() {
  const org = orgIdSchema.safeParse(env.HUB_LEAD_INTAKE_ORG_ID?.trim().toLowerCase());
  const key = env.HUB_LEAD_INTAKE_KEY;
  if (!org.success || !key || !keyPattern.test(key)) return null;
  return { orgId: org.data, key };
}

export function hasSiteLeadIntakeKey(request: Request, key: string): boolean {
  const auth = request.headers.get('authorization') ?? '';
  const supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return keyPattern.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(key));
}

export function siteLeadBookingOrg(request: Request): string | null {
  const config = siteLeadIntakeConfig();
  return config && hasSiteLeadIntakeKey(request, config.key) ? config.orgId : null;
}
