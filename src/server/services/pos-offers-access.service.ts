import { sql } from 'drizzle-orm';
import { isModuleAvailable, type ModuleStates } from '$lib/modules/availability';
import type { CoreCtx } from '$server/auth/core-ctx';
import { OperatorAuthorityError } from '$server/auth/active-operator-principal';
import { isSimulating } from '$server/auth/effective-authority';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { applyOrgTxScope, type CoreTx } from '$server/db/with-org-core';
import { resolveFreshCapabilitiesReadOnlyInTransaction } from './rbac.service';

export interface OffersContactRef {
  id: string;
  partyId: string | null;
}

type OffersAccess<T> = { allowed: true; value: T } | { allowed: false; status: 403 | 404 };

/**
 * Admit a contact and run the caller's read in the same POS snapshot. The CRM
 * page returns occupancy only; the click endpoint uses the verified reference.
 * The callback must use this transaction and must not acquire another one.
 */
export async function withPosOffersAccess<T>(
  ctx: CoreCtx,
  locals: App.Locals,
  contactId: string,
  read: (tx: CoreTx, contact: OffersContactRef) => Promise<T> | T,
): Promise<OffersAccess<T>> {
  const { tenantId, profileId } = ctx;
  if (
    !profileId ||
    locals.user?.supabaseId !== profileId ||
    locals.tenantCtx?.tenantId !== tenantId
  ) {
    return { allowed: false, status: 403 };
  }
  if (locals.orgKind !== 'business') return { allowed: false, status: 404 };
  const ambient = currentAmbientOrgTx();
  if (ambient && !ambient.closed) throw new Error('POS offers cannot share an org transaction');

  const bypassGrants = locals.user.role === 'admin' && !isSimulating();
  try {
    return await getOrgTransactionDb(ctx.db).transaction(
      async (tx): Promise<OffersAccess<T>> => {
        await applyOrgTxScope(tx, tenantId, profileId);
        const modules = await tx.execute<{ module_id: string; enabled: boolean }>(
          sql`select module_id, enabled from app_modules
              where org_id = ${tenantId} and module_id in ('crm', 'pos')`,
        );
        const apps = await tx.execute<{ app: string }>(
          sql`select app from org_apps where org_id = ${tenantId}::uuid`,
        );
        const moduleStates: ModuleStates = Object.fromEntries(
          modules.map((row) => [row.module_id, row.enabled]),
        );
        const availability = {
          kind: locals.orgKind,
          moduleStates,
          apps: apps.length ? apps.map((row) => row.app) : undefined,
        };
        if (!isModuleAvailable('crm', availability) || !isModuleAvailable('pos', availability)) {
          return { allowed: false, status: 404 };
        }

        // Even the platform admin must have an active principal in this org.
        // For members, apply both grants and ownership from the same fresh,
        // simulation-narrowed capabilities, never the cached ownerFilter.
        const { capabilities } = await resolveFreshCapabilitiesReadOnlyInTransaction(
          tx,
          tenantId,
          profileId,
        );
        if (
          !bypassGrants &&
          (!capabilities.can('crm', 'view') || !capabilities.can('pos', 'view'))
        ) {
          return { allowed: false, status: 403 };
        }
        const ownerScoped = !bypassGrants && capabilities.ownerScoped('crm');
        const [contact] = await tx.execute<{ id: string; partyId: string | null }>(
          sql`select id::text, party_id::text as "partyId" from crm_contacts
              where org_id = ${tenantId} and id = ${contactId}::uuid
              ${ownerScoped ? sql`and owner_id = ${profileId}::uuid` : sql``}`,
        );
        if (!contact) return { allowed: false, status: 404 };
        return { allowed: true, value: await read(tx, contact) };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  } catch (cause) {
    if (
      cause instanceof OperatorAuthorityError &&
      (cause.code === 'operator_principal_inactive' || cause.code === 'operator_scope_invalid')
    ) {
      return { allowed: false, status: 403 };
    }
    throw cause;
  }
}
