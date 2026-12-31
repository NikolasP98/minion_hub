import { json } from '@sveltejs/kit';
import { hasSiteLeadIntakeKey, siteLeadIntakeConfig } from '$server/auth/site-lead-intake';
import { z } from 'zod';
import { sqlStateOf } from '$server/auth/active-operator-principal';
import { checkSharedRateLimit } from '$server/auth/shared-rate-limit';
import { saveSiteLead } from '$server/services/site-lead-intake.service';
import type { RequestHandler } from './$types';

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
  const config = siteLeadIntakeConfig();
  if (!config) return refuse(503, 'intake_not_configured');
  if (!hasSiteLeadIntakeKey(request, config.key)) return refuse(401, 'unauthorized');

  if (!(await checkSharedRateLimit(`site-lead-intake:${config.orgId}`, 60))) {
    return refuse(429, 'too_many_requests');
  }

  const submission = submissionSchema.safeParse(await request.json().catch(() => null));
  if (!submission.success) return refuse(400, 'invalid_submission');

  try {
    const bookingRef = await saveSiteLead(config.orgId, submission.data);
    if (!bookingRef) {
      return refuse(503, 'intake_not_configured');
    }
    return json({ ok: true, bookingRef }, { headers: noStore });
  } catch (error) {
    // Query errors can include submitted data. Log only the SQLSTATE.
    console.error(
      '[lead-intake] could not save website submission',
      sqlStateOf(error) ?? 'unknown',
    );
    return refuse(503, 'intake_unavailable');
  }
};
