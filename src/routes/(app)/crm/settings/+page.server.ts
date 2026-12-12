import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied, viewableModules } from '$server/auth/dataset-ctx';
import { listTags } from '$server/services/crm-contacts.service';
import { getAccountScopeLive } from '$server/services/crm-channels.service';
import { hiddenChannelsFor } from '$server/services/whatsapp-switch.service';
import { ownerFilter, shouldMaskSensitive } from '$server/services/rbac.service';
import {
  scanStandardizationCached,
  findDuplicatesCached,
  findBlanksCached,
} from '$server/services/crm-cleanup.service';

export const load: PageServerLoad = async ({ locals, depends }) => {
  const ctx = await datasetCtx(locals, 'crm');
  if (isDenied(ctx)) return { crm: ctx }; // rendered by DataSource (spec 039)
  depends('crm:tags');
  depends('crm:accounts');
  depends('crm:cleanup');
  // `tags` drives the DEFAULT tab — await it so the page is interactive at once.
  // `scope` needs a live gateway RPC (channels.status) and only feeds the
  // non-default "Channels" tab, so we STREAM it (return the promise unawaited):
  // the page paints immediately and the account manager resolves in the
  // background instead of blocking every settings visit on the gateway. Kept
  // resilient (never rejects) so a slow/down gateway degrades, not errors.
  const tags = await listTags(ctx, 'crm');
  // Channel accounts are CHANNELS data: own handle; denied => the legacy empty scope (spec 039).
  const chan = await datasetCtx(locals, 'channels');
  // Spec 168 owner rule: accounts on a switched-off channel (WhatsApp) are not listed here.
  const hiddenChannels = await hiddenChannelsFor(locals);
  const scope = (
    isDenied(chan) ? Promise.reject(new Error('channels denied')) : getAccountScopeLive(chan)
  )
    .then((s) => ({
      ...s,
      added: s.added.filter((a) => !hiddenChannels.includes(a.channel)),
      available: s.available.filter((a) => !hiddenChannels.includes(a.channel)),
    }))
    .catch(
      () =>
        ({ added: [], available: [], legacy: true }) as Awaited<
          ReturnType<typeof getAccountScopeLive>
        >,
    );
  // Record-level (if-owner) + field-level (PII/`_relationship`) scope for BOTH
  // hygiene scans — dup groups and blank contacts expose dni/phone/identities
  // and `_relationship`, so a masked or owner-scoped caller must get a scoped
  // (separately cached) payload. Same as the roster/detail page (F1b).
  const [ownerId, maskSensitive] = await Promise.all([
    ownerFilter(locals, 'crm'),
    shouldMaskSensitive(locals, 'crm'),
  ]);
  // `cleanup` feeds the non-default "Hygiene" tab and runs two cached scans;
  // STREAM it too (unawaited promise) so it never blocks the default Tags tab.
  const cleanup = Promise.all([
    scanStandardizationCached(ctx),
    findDuplicatesCached(ctx, { ownerId, maskSensitive }),
    findBlanksCached(ctx, { ownerId, maskSensitive }),
  ])
    .then(([fixes, groups, blanks]) => ({ fixes, groups, blanks }))
    .catch(
      () =>
        ({ fixes: [], groups: [], blanks: [] }) as {
          fixes: never[];
          groups: never[];
          blanks: never[];
        },
    );
  return { crm: { tags, scope, cleanup } };
};
