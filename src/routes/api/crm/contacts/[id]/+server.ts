import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { ownerFilter, shouldMaskSensitive } from '$server/services/rbac.service';
import { sanitizeContactFields } from '$lib/pii';
import {
  getContact,
  getContactTimeline,
  getContactTags,
  updateContact,
  softDeleteContact,
  hardDeleteContact,
} from '$server/services/crm-contacts.service';
import { hideContactChannels } from '$server/services/crm-channel-visibility';
import { hiddenChannelsFor } from '$server/services/whatsapp-switch.service';
import { StaleWriteError } from '$server/services/errors';
import { isGuardianEligibilityFailure } from '$server/services/crm-guardians.service';

/** GET /api/crm/contacts/[id] — record + identities + stats + journey timeline + tags. */
export const GET: RequestHandler = async ({ locals, params, url }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const id = params.id!;
  const [ownerId, maskPii, hiddenChannels] = await Promise.all([
    ownerFilter(locals, 'crm'),
    shouldMaskSensitive(locals, 'crm'),
    hiddenChannelsFor(locals),
  ]);
  const record = hiddenChannels.includes('whatsapp')
    ? await getContact(ctx, id, ownerId, maskPii, true)
    : await getContact(ctx, id, ownerId, maskPii);
  if (!record) throw error(404, 'Contact not found');
  // Same channel projection as the detail page (spec 168): an Off channel's rows and identities stay out.
  const timeline = await getContactTimeline(
    ctx,
    id,
    Number(url.searchParams.get('timelineLimit') ?? 100),
    hiddenChannels,
  );
  const tags = await getContactTags(ctx, id);
  return json({ ...hideContactChannels(record, hiddenChannels), timeline, tags });
};

const patchSchema = z.object({
  displayName: z.string().max(500).nullable().optional(),
  ownerId: z.string().max(200).nullable().optional(),
  lifecycleOverride: z.string().max(200).nullable().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  phone: z.string().max(50).nullable().optional(),
  expectedUpdatedAt: z.coerce.date().optional(),
  dob: z.string().date().nullable().optional(),
});

/** PATCH /api/crm/contacts/[id] — name, owner, lifecycle override, custom fields. */
export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const [ownerId, maskSensitive, hiddenChannels] = await Promise.all([
    ownerFilter(locals, 'crm'),
    shouldMaskSensitive(locals, 'crm'),
    hiddenChannelsFor(locals),
  ]);
  const hideStoredJourney = hiddenChannels.includes('whatsapp');
  // Record-level scope: an owner-scoped role may only mutate contacts it owns
  // (same 404-not-403 posture as GET, so existence is not leaked).
  if (ownerId && !(await getContact(ctx, params.id!, ownerId, true))) {
    throw error(404, 'Contact not found');
  }
  const body = await parseBody(request, patchSchema);
  // The phone is masked for this principal: refuse rather than silently ignore it.
  if (maskSensitive && body.phone !== undefined) throw error(403, 'sensitive_fields_restricted');
  try {
    const contact = await updateContact(
      ctx,
      params.id!,
      {
        displayName: body.displayName,
        ownerId: body.ownerId,
        lifecycleOverride: body.lifecycleOverride,
        customFields: body.customFields,
        phone: body.phone,
        dob: body.dob,
      },
      body.expectedUpdatedAt,
      { canWriteSensitiveFields: !maskSensitive },
    );
    if (!contact) throw error(404, 'Contact not found');
    // Same principal-aware sanitizer as GET/getContact — a masked/unowned
    // caller must not recover `_relationship` (or `_relationshipClaim`, for
    // any caller) via the mutation response (F1c).
    return json({
      contact: {
        ...contact,
        customFields: sanitizeContactFields(
          contact.customFields as Record<string, unknown>,
          maskSensitive,
          hideStoredJourney,
        ),
      },
    });
  } catch (e) {
    if (e instanceof StaleWriteError) {
      const current = e.current as Record<string, unknown> & {
        customFields?: Record<string, unknown> | null;
      };
      return json(
        {
          error: 'stale',
          current: {
            ...current,
            customFields: sanitizeContactFields(
              current.customFields,
              maskSensitive,
              hideStoredJourney,
            ),
          },
        },
        { status: 409 },
      );
    }
    if (isGuardianEligibilityFailure(e))
      throw error(422, e instanceof Error ? e.message : 'Guardian eligibility violation');
    throw e;
  }
};

/** DELETE /api/crm/contacts/[id] — soft by default; ?hard=true for right-to-erasure. */
export const DELETE: RequestHandler = async ({ locals, params, url }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const ownerId = await ownerFilter(locals, 'crm');
  if (ownerId && !(await getContact(ctx, params.id!, ownerId, true))) {
    throw error(404, 'Contact not found');
  }
  if (url.searchParams.get('hard') === 'true') {
    await hardDeleteContact(ctx, params.id!);
  } else {
    await softDeleteContact(ctx, params.id!);
  }
  return json({ ok: true });
};
