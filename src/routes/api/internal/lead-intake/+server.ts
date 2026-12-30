import { timingSafeEqual } from 'node:crypto';
import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { z } from 'zod';
import { sqlStateOf } from '$server/auth/active-operator-principal';
import { checkSharedRateLimit } from '$server/auth/shared-rate-limit';
import { saveSiteLead } from '$server/services/site-lead-intake.service';
import type { RequestHandler } from './$types';

const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const orgIdSchema = z.uuid();
// Keep this dot-atom and DNS-label rule in sync with the Site relay.
const emailPattern =
  /^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const submissionSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().toLowerCase().max(320).regex(emailPattern),
  phone: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim().slice(0, 40) : ''),
    z.string(),
  ),
  company: z.string().trim().max(200).default(''),
  message: z.string().trim().max(2000).default(''),
});

const noStore = { 'cache-control': 'no-store' };
const refuse = (status: number, code: string) =>
  json({ error: code }, { status, headers: noStore });

/** Server-to-server, with the organization determined exclusively by Hub configuration. */
export const POST: RequestHandler = async ({ request }) => {
  const org = orgIdSchema.safeParse(env.HUB_LEAD_INTAKE_ORG_ID?.trim().toLowerCase());
  const key = env.HUB_LEAD_INTAKE_KEY;
  if (!org.success || !key || !keyPattern.test(key)) return refuse(503, 'intake_not_configured');

  const auth = request.headers.get('authorization') ?? '';
  const supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!keyPattern.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(key))) {
    return refuse(401, 'unauthorized');
  }

  if (!(await checkSharedRateLimit(`site-lead-intake:${org.data}`, 60))) {
    return refuse(429, 'too_many_requests');
  }

  const submission = submissionSchema.safeParse(await request.json().catch(() => null));
  if (!submission.success) return refuse(400, 'invalid_submission');

  try {
    if (!(await saveSiteLead(org.data, submission.data))) {
      return refuse(503, 'intake_not_configured');
    }
    return json({ ok: true }, { headers: noStore });
  } catch (error) {
    // Query errors can include submitted data. Log only the SQLSTATE.
    console.error(
      '[lead-intake] could not save website submission',
      sqlStateOf(error) ?? 'unknown',
    );
    return refuse(503, 'intake_unavailable');
  }
};
