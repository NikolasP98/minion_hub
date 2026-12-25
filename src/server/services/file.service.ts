import { AttachmentError, requireAccessIdentity, type AttachmentAccess } from './attachment-access';
import {
  withLockedAttachmentFile,
  isManagedAttachment,
  requireReadableAttachmentFile,
  canReadAttachmentFile,
  canReadClinicalAttachment,
  LEGACY_CLINICAL_FILE_ORG,
  deleteManagedAttachment,
} from './attachment-lifecycle';
import { eq, and, desc, sql } from 'drizzle-orm';
import { files } from '@minion-stack/db/pg';
import { cached, invalidateTags, keys, tags } from '@minion-stack/cache';
import { newId } from '$server/db/utils';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { resolveCommittedBrowserCapabilities } from './rbac.service';
import { getStorage } from '$server/storage/blob';
import { scopeData } from './base';
import type { CoreCtx } from '$server/auth/core-ctx';

// Limits + MIME allowlist + the pure validator live in a client-safe module
// (`$lib/attachments/limits`) so `AttachmentButton`'s pre-check can import the
// same constants without pulling in server-only code. Re-exported here so
// every existing server import site (this file's callers, routes, tests)
// keeps working unchanged.
export {
  ATTACHMENT_LIMITS,
  ATTACHMENT_MIME_ALLOWLIST,
  validateAttachment,
  type AttachmentValidationCode,
  type AttachmentValidationResult,
} from '$lib/attachments/limits';
import { ATTACHMENT_LIMITS, type AttachmentValidationResult } from '$lib/attachments/limits';

/** Org storage quota check — sums `files.size_bytes` for this tenant (no
 *  dedicated quota column; the running total IS the source of truth). */
export async function assertOrgQuota(
  ctx: CoreCtx,
  additionalBytes: number,
): Promise<AttachmentValidationResult> {
  const fits = await withOrgCore(ctx, async (tx) => {
    if (ctx.tenantId === LEGACY_CLINICAL_FILE_ORG) {
      const [result] = await tx.execute<{ fits: boolean }>(sql`
        select public.clinic_file_upload_fits(${ctx.tenantId}::uuid,
          ${additionalBytes}::bigint,${ATTACHMENT_LIMITS.orgQuotaBytes}::bigint) fits
      `);
      return result?.fits === true;
    }
    const rows = await tx
      .select({ total: sql<number>`coalesce(sum(${files.sizeBytes}), 0)` })
      .from(files)
      .where(eq(files.tenantId, ctx.tenantId));
    return Number(rows[0]?.total ?? 0) + additionalBytes <= ATTACHMENT_LIMITS.orgQuotaBytes;
  });
  if (!fits) {
    return {
      ok: false,
      code: 'quota_exceeded',
      message: `org storage quota exceeded (limit ${ATTACHMENT_LIMITS.orgQuotaBytes} bytes)`,
    };
  }
  return { ok: true };
}

export interface FileUploadInput {
  fileName: string;
  contentType: string;
  data: Buffer | Uint8Array;
  category?: string;
  uploadedBy?: string;
  /** e.g. 'public, max-age=31536000, immutable' for immutable-by-fileId blobs (meta thumbnails). */
  cacheControl?: string;
}

export async function uploadFile(ctx: CoreCtx, input: FileUploadInput) {
  const id = newId();
  const category = input.category ?? 'general';
  const b2FileKey = `${ctx.tenantId}/${category}/${id}/${input.fileName}`;

  await getStorage().put(b2FileKey, input.data, input.contentType, {
    cacheControl: input.cacheControl,
  });

  await withOrgCore(ctx, (tx) =>
    tx.insert(files).values({
      id,
      tenantId: ctx.tenantId,
      uploadedBy: input.uploadedBy ?? null,
      b2FileKey,
      fileName: input.fileName,
      contentType: input.contentType,
      sizeBytes: input.data.byteLength,
      category,
    }),
  );

  await invalidateTags(tags.tenantDomain(ctx.tenantId, 'files'));
  return id;
}

export async function getFileUrl(ctx: CoreCtx, id: string, expiresIn?: number) {
  if (ctx.tenantId === LEGACY_CLINICAL_FILE_ORG) {
    try {
      return await withLockedAttachmentFile(ctx, id, [], async (_tx, locked) => {
        if (locked.clinical) return null;
        return {
          ...locked.file,
          url: await getStorage().getSignedUrl(locked.file.b2FileKey, expiresIn),
        };
      });
    } catch (cause) {
      if (cause instanceof AttachmentError && cause.code === 'not_found') return null;
      throw cause;
    }
  }
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.tenantId, ctx.tenantId), ordinaryFileOnly(ctx))),
  );

  const file = rows[0];
  if (!file) return null;

  const url = await getStorage().getSignedUrl(file.b2FileKey, expiresIn);
  return { ...file, url };
}

export async function deleteFile(ctx: CoreCtx, id: string) {
  const deleteInTx = async (tx: CoreTx, key: string) => {
    await getStorage().delete(key);
    await tx.delete(files).where(and(eq(files.id, id), eq(files.tenantId, ctx.tenantId)));
    return true;
  };
  const file =
    ctx.tenantId === LEGACY_CLINICAL_FILE_ORG
      ? await withLockedAttachmentFile(ctx, id, [], (tx, locked) =>
          locked.clinical ? Promise.resolve(false) : deleteInTx(tx, locked.file.b2FileKey),
        ).catch((cause: unknown) => {
          if (cause instanceof AttachmentError && cause.code === 'not_found') return false;
          throw cause;
        })
      : await withOrgCore(ctx, async (tx) => {
          const [found] = await tx
            .select({ b2FileKey: files.b2FileKey })
            .from(files)
            .where(and(eq(files.id, id), eq(files.tenantId, ctx.tenantId)));
          return found ? deleteInTx(tx, found.b2FileKey) : false;
        });
  if (!file) return;

  await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'files'), ...tags.entity('file', id)]);
}

function ordinaryFileOnly(ctx: CoreCtx) {
  return ctx.tenantId === LEGACY_CLINICAL_FILE_ORG
    ? sql`not public.is_legacy_clinical_file(${files.tenantId}::text,${files.id})`
    : undefined;
}

function fileCandidates(ctx: CoreCtx, category: string | undefined, includeClinical: boolean) {
  return withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(files)
      .where(
        and(
          eq(files.tenantId, ctx.tenantId),
          category ? eq(files.category, category) : undefined,
          includeClinical ? undefined : ordinaryFileOnly(ctx),
        ),
      )
      .orderBy(desc(files.createdAt))
      .limit(200),
  );
}

export async function listFiles(ctx: CoreCtx, category?: string) {
  if (ctx.tenantId === LEGACY_CLINICAL_FILE_ORG) return fileCandidates(ctx, category, false);
  return cached(
    keys.hub('files', { t: ctx.tenantId, d: scopeData({ category }) }),
    { ttl: '5m', swr: '30s', tags: tags.tenantDomain(ctx.tenantId, 'files') },
    () => fileCandidates(ctx, category, false),
  );
}

/** Browser file routes must use these policy-aware operations. Internal callers
 * of getFileUrl establish their own domain authority (for example imports).
 * A durable attachment registration prevents generic/raw routes bypassing it. */
export async function getAuthorizedFileUrl(
  ctx: CoreCtx,
  id: string,
  access: AttachmentAccess,
  expiresIn?: number,
) {
  return withLockedAttachmentFile(ctx, id, [], async (tx, locked) => {
    const attachmentManaged = isManagedAttachment(locked);
    if (attachmentManaged) await requireReadableAttachmentFile(tx, ctx, access, locked);
    // Keep the file locked while signing an ordinary URL. Classification
    // writers take the same lock and cannot change modes before admission.
    const url = locked.clinical
      ? clinicalFileUrl(id)
      : await getStorage().getSignedUrl(locked.file.b2FileKey, attachmentManaged ? 900 : expiresIn);
    return { ...locked.file, attachmentManaged, clinical: locked.clinical, url };
  });
}
export const clinicalFileUrl = (id: string) => `/api/files/${encodeURIComponent(id)}/raw`;

export async function streamClinicalFile(
  ctx: CoreCtx,
  id: string,
  key: string,
  admitted: AttachmentAccess,
  requestFetch: typeof fetch,
) {
  let upstream: Response;
  try {
    upstream = await requestFetch(await getStorage().getSignedUrl(key, 60), {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    throw new AttachmentError('not_found', 'file not found');
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    throw new AttachmentError('not_found', 'file not found');
  }
  // Admit delivery using one newly opened committed snapshot after the
  // upstream fetch. The request's initial CRM scope remains a ceiling.
  try {
    requireAccessIdentity(ctx, admitted);
    const allowed = await getOrgTransactionDb(ctx.db).transaction(
      async (tx) => {
        const fresh = await resolveCommittedBrowserCapabilities(
          tx,
          ctx.tenantId,
          admitted.profileId,
        );
        const initial = admitted.modules.crm;
        if (
          !initial.view ||
          !fresh ||
          !(fresh.platformAdmin || fresh.capabilities.can('crm', 'view'))
        )
          return false;
        const ownerId =
          initial.ownerId ??
          (!fresh.platformAdmin && fresh.capabilities.ownerScoped('crm')
            ? admitted.profileId
            : undefined);
        return withOrgCoreTransaction(ctx, tx, async (scoped) => {
          const [file] = await scoped.execute<{ readable: boolean }>(sql`
          select exists(select from public.files f
            where f.tenant_id=${ctx.tenantId}::uuid and f.id=${id} and f.b2_file_key=${key}
              and public.is_legacy_clinical_file(f.tenant_id::text,f.id)
              and not exists(select from public.attachment_file_state s
                where s.org_id=f.tenant_id::text and s.file_id=f.id
                  and (s.state='deleting' or s.file_key<>f.b2_file_key))) readable
        `);
          return (
            file?.readable === true &&
            canReadClinicalAttachment(
              scoped,
              ctx,
              {
                ...admitted,
                modules: { ...admitted.modules, crm: { view: true, edit: false, ownerId } },
              },
              id,
            )
          );
        });
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    if (!allowed) throw new AttachmentError('not_found', 'file not found');
  } catch {
    await upstream.body.cancel().catch(() => {});
    throw new AttachmentError('not_found', 'file not found');
  }
  return new Response(upstream.body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
    },
  });
}

export async function listAuthorizedFiles(
  ctx: CoreCtx,
  category: string | undefined,
  access: AttachmentAccess,
) {
  // This tenant can have file-and-profile grants. Resolve those under the
  // current identity instead of sharing their candidate list in the tenant cache.
  const candidates =
    ctx.tenantId === LEGACY_CLINICAL_FILE_ORG
      ? await fileCandidates(ctx, category, true)
      : await listFiles(ctx, category);
  const result: typeof candidates = [];
  for (const candidate of candidates) {
    try {
      const file = await withLockedAttachmentFile(ctx, candidate.id, [], async (tx, locked) => {
        if (isManagedAttachment(locked) && !(await canReadAttachmentFile(tx, ctx, access, locked)))
          return null;
        return locked.file;
      });
      if (file) result.push(file);
    } catch (e) {
      if (!(e instanceof AttachmentError) || e.code !== 'not_found') throw e;
    }
  }
  return result;
}
export async function deleteAuthorizedFile(ctx: CoreCtx, id: string, access: AttachmentAccess) {
  const managed = await withLockedAttachmentFile(ctx, id, [], async (tx, locked) => {
    if (isManagedAttachment(locked)) return true;
    // Preserve generic-file behavior, but hold its row lock so attachment
    // registration cannot race the old generic deletion path.
    await getStorage().delete(locked.file.b2FileKey);
    await tx.delete(files).where(and(eq(files.id, id), eq(files.tenantId, ctx.tenantId)));
    return false;
  });
  if (managed) await deleteManagedAttachment(ctx, id, access);
  await invalidateTags([...tags.tenantDomain(ctx.tenantId, 'files'), ...tags.entity('file', id)]);
}
