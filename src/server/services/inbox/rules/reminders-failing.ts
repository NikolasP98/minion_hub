import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { appNotifications } from '$server/db/pg-inbox-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { effectiveChannels, getReminderConfig } from '$server/services/reminder-config.service';
import { getChannelCatalog } from '$server/services/crm-channels.service';
import type { CatalogAccount } from '$server/services/crm-contacts.service';
import type { Draft } from '$server/services/inbox/inbox.service';
import type { Rule, RuleResult } from './types';

/**
 * Spec 139 §6: staff learn that appointment reminders are not reaching clients. One notice per org
 * and cause: `reminders.send_failed` (failed sends in the last hour) and `reminders.account_unlinked`
 * (reminders on, a chosen WhatsApp account not linked). Before this, a failed send was visible only
 * on the Recordatorios page (FACES, 25 Nov 2026: 25 failed sends, nobody told).
 */
export const SEND_FAILED = 'reminders.send_failed';
export const ACCOUNT_UNLINKED = 'reminders.account_unlinked';
const KINDS = [SEND_FAILED, ACCOUNT_UNLINKED];
const FAILED_WINDOW = sql`interval '1 hour'`;

/** The dedupe key is unique forever (a resolved row blocks its key), so a key names one episode:
 *  the cause and the UTC day it was raised. shortcut: a failure that lasts past midnight UTC raises
 *  a second notice the next day (the previous one is resolved); fine for a daily "still broken". */
const keyFor = (kind: string, orgId: string, now: Date) =>
  `${kind}:${orgId}:${now.toISOString().slice(0, 10)}`;

export interface UnlinkedAccount {
  accountId: string;
  label: string;
}

/** The chosen WhatsApp accounts the gateway reports as not linked, or absent from its catalog.
 *  Pure; exported for the test. `catalog` null = the gateway did not answer (unknown). */
export function unlinkedChosen(
  chosen: Array<{ channel: string; accountId: string | null }>,
  catalog: Pick<CatalogAccount, 'channel' | 'accountId' | 'name' | 'phone' | 'linked'>[],
): UnlinkedAccount[] {
  return chosen
    .filter((c) => c.channel === 'whatsapp' && c.accountId)
    .flatMap((c) => {
      const a = catalog.find((x) => x.channel === 'whatsapp' && x.accountId === c.accountId);
      if (a && a.linked !== false) return [];
      return [{ accountId: c.accountId!, label: a?.name ?? a?.phone ?? c.accountId! }];
    });
}

// shortcut: fixed Spanish like the other rules (a cron tick has no request locale).
function failedDraft(orgId: string, count: number, now: Date): Draft {
  return {
    scope: 'role',
    orgId,
    capability: 'scheduling:manage',
    kind: SEND_FAILED,
    severity: 'critical',
    title: 'Recordatorios sin enviar',
    body: `${count === 1 ? '1 recordatorio no se envió' : `${count} recordatorios no se enviaron`} en la última hora. Los clientes no lo recibieron y no se reintenta. Revisa el número de WhatsApp en Recordatorios.`,
    href: '/scheduling/reminders',
    subjectType: 'reminders',
    subjectId: orgId,
    dedupeKey: keyFor(SEND_FAILED, orgId, now),
    data: { failedLastHour: count },
  };
}

function unlinkedDraft(orgId: string, accounts: UnlinkedAccount[], now: Date): Draft {
  return {
    scope: 'role',
    orgId,
    capability: 'scheduling:manage',
    kind: ACCOUNT_UNLINKED,
    severity: 'critical',
    title: 'Recordatorios: WhatsApp desconectado',
    body: `El número «${accounts.map((a) => a.label).join(', ')}» elegido para los recordatorios no está vinculado, así que no se envía nada. Vuelve a vincularlo en Canales o elige otro número en Recordatorios.`,
    href: '/scheduling/reminders',
    subjectType: 'reminders',
    subjectId: orgId,
    dedupeKey: keyFor(ACCOUNT_UNLINKED, orgId, now),
    data: { accounts: accounts.map((a) => a.accountId) },
  };
}

export const remindersFailingRule: Rule = {
  key: 'reminders.failing',
  toggleId: 'scheduling',
  async evaluate(ctx: CoreCtx, now: Date): Promise<RuleResult> {
    const config = await getReminderConfig(ctx);
    const { failed, open } = await withOrgCore(ctx, async (tx) => {
      const rows = (await tx.execute(sql`
        select count(*)::int as n from sched_reminders
        where org_id = ${ctx.tenantId} and status = 'failed'
          and created_at > ${now.toISOString()}::timestamptz - ${FAILED_WINDOW}
      `)) as unknown as Array<{ n: number }>;
      const existing = await tx
        .select({ kind: appNotifications.kind, dedupeKey: appNotifications.dedupeKey })
        .from(appNotifications)
        .where(
          and(
            eq(appNotifications.orgId, ctx.tenantId),
            inArray(appNotifications.kind, KINDS),
            isNull(appNotifications.resolvedAt),
          ),
        );
      return { failed: Number(rows[0]?.n ?? 0), open: existing };
    });

    const upserts: Draft[] = [];
    // A cause that holds keeps today's notice; one that cleared resolves every open notice of its kind.
    const keep = new Set<string>();
    if (failed > 0) {
      const d = failedDraft(ctx.tenantId, failed, now);
      upserts.push(d);
      keep.add(d.dedupeKey!);
    }

    // Asked only while reminders are on, outside the DB transaction (a gateway call, 2.5 s cap).
    const chosen = config.enabled ? effectiveChannels(config) : [];
    const catalog = chosen.some((c) => c.channel === 'whatsapp' && c.accountId)
      ? await getChannelCatalog(ctx)
      : null;
    const unknownLink =
      catalog === null && chosen.some((c) => c.channel === 'whatsapp' && c.accountId);
    const unlinked = catalog ? unlinkedChosen(chosen, catalog.accounts) : [];
    if (unlinked.length) {
      const d = unlinkedDraft(ctx.tenantId, unlinked, now);
      upserts.push(d);
      keep.add(d.dedupeKey!);
    }

    const resolve = open
      .filter((r) => r.dedupeKey && !keep.has(r.dedupeKey))
      // The gateway did not answer: the link state is unknown, so an unlinked notice stays as it is.
      .filter((r) => !(unknownLink && r.kind === ACCOUNT_UNLINKED))
      .map((r) => r.dedupeKey!);
    return { upserts, resolve };
  },
};
