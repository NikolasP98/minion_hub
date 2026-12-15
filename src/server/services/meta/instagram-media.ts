import { and, eq, gt, inArray, sql, type SQLWrapper } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import {
  instagramRequestPolicy,
  readInstagramProjection,
  readInstagramResponseViewer,
} from './instagram-request';
import { hasOrgCapability } from '../rbac.service';
import {
  canReadAttachmentFile,
  isManagedAttachment,
  lockPreparedAttachmentFiles,
  trashCutoff,
  visibleLinksInTx,
  type AttachmentFile,
} from '../attachment-lifecycle';
import {
  attachmentAccessFromCapabilities,
  canAccessAttachmentObject,
  type AttachmentObjectRef,
} from '../attachment-access';
import type { AttachmentWithLinks, TrashedAttachment } from '../attachments.service';
import { attachmentTrash } from '$server/db/pg-attachments-schema';

function instagramMediaBindings(orgId: string, fileId: SQLWrapper | string) {
  return sql`from public.meta_post_media
    where org_id = ${orgId} and platform = 'ig' and file_id = ${fileId}`;
}

export function withoutInstagramMirror(orgId: string, fileId: SQLWrapper) {
  return sql`not exists (select 1 ${instagramMediaBindings(orgId, fileId)})`;
}

export function instagramMediaBinding(tx: CoreTx, orgId: string, fileId: string) {
  return tx.execute<{ post_id: string }>(sql`
    select post_id ${instagramMediaBindings(orgId, fileId)}
    order by post_id
    limit 1
  `);
}

type FileList =
  | { kind: 'files'; files: AttachmentFile[] }
  | { kind: 'active'; ref: AttachmentObjectRef; files: AttachmentWithLinks[] }
  | { kind: 'trash'; ref: AttachmentObjectRef; files: TrashedAttachment[] };

function fileRows(list: FileList): AttachmentFile[] {
  return list.kind === 'files' ? list.files : list.files.map((entry) => entry.file);
}

async function mirrorCustody(tx: CoreTx, ctx: CoreCtx, ids: string[], lock: boolean) {
  if (!ids.length) return [];
  return tx.execute<{ file_id: string; post_id: string }>(sql`
    select file_id, post_id from public.meta_post_media
    where org_id = ${ctx.tenantId} and platform = 'ig'
      and file_id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
    order by file_id, post_id
    ${lock ? sql`for share` : sql.empty()}
  `);
}

export async function prepareInstagramFileList(
  ctx: CoreCtx,
  locals: App.Locals,
  platform: App.Platform | undefined,
  setHeaders: (headers: Record<string, string>) => void,
) {
  let binding: ((tx: CoreTx) => Promise<boolean>) | undefined;
  const projection = await readInstagramProjection(ctx, platform, setHeaders, async (tx) =>
    binding ? binding(tx) : false,
  );
  const includeInstagram =
    projection && projection.includeInstagram && (await hasOrgCapability(locals, 'ads', 'view'));
  const wasAdmin = locals.user?.role === 'admin';
  return {
    includeInstagram,
    async bind(list: FileList) {
      if (!projection || projection.revision === 'unavailable') return;
      const prepared = fileRows(list);
      const ids = prepared.map((file) => file.id);
      const mirrors = includeInstagram
        ? await withOrgCore(ctx, (tx) => mirrorCustody(tx, ctx, ids, false))
        : [];
      binding = async (tx) => {
        const caps = await readInstagramResponseViewer(tx, ctx, wasAdmin);
        if (mirrors.length && caps && !caps.can('ads', 'view')) return false;
        const access = attachmentAccessFromCapabilities(ctx, caps);
        const locked = await lockPreparedAttachmentFiles(
          tx,
          ctx,
          ids,
          list.kind === 'files' ? [] : [list.ref],
        );
        if (JSON.stringify(mirrors) !== JSON.stringify(await mirrorCustody(tx, ctx, ids, true)))
          return false;
        if (
          list.kind !== 'files' &&
          !(await canAccessAttachmentObject(tx, ctx, access, list.ref, 'view'))
        )
          return false;
        const trash =
          list.kind === 'trash' && ids.length
            ? await tx
                .select()
                .from(attachmentTrash)
                .where(
                  and(
                    eq(attachmentTrash.orgId, ctx.tenantId),
                    eq(attachmentTrash.objectType, list.ref.objectType),
                    eq(attachmentTrash.objectId, list.ref.objectId),
                    inArray(attachmentTrash.fileId, ids),
                    gt(attachmentTrash.hiddenAt, trashCutoff()),
                  ),
                )
            : [];
        for (const file of locked) {
          const id = file.file.id;
          if (
            file.state?.state === 'deleting' ||
            JSON.stringify(file.file) !== JSON.stringify(prepared.find((row) => row.id === id))
          )
            return false;
          if (list.kind === 'trash') {
            const previous = list.files.find((entry) => entry.file.id === id);
            const current = trash.find((row) => row.fileId === id);
            if (
              !current ||
              !previous ||
              current.hiddenAt.getTime() !== previous.hiddenAt.getTime() ||
              current.hiddenBy !== previous.hiddenBy
            )
              return false;
          } else if (
            isManagedAttachment(file) &&
            !(await canReadAttachmentFile(tx, ctx, access, file))
          ) {
            return false;
          }
          if (list.kind === 'active') {
            const visible = await visibleLinksInTx(tx, ctx, access, file.refs);
            const current = new Set(
              visible.map(({ objectType, objectId }) => `${objectType}:${objectId}`),
            );
            const previous = list.files.find((entry) => entry.file.id === id);
            if (
              !current.has(`${list.ref.objectType}:${list.ref.objectId}`) ||
              !previous?.links.every(({ objectType, objectId }) =>
                current.has(`${objectType}:${objectId}`),
              )
            )
              return false;
          }
        }
        return true;
      };
    },
  };
}

/** Check retained mirror custody before minting any browser-visible download URL. */
export async function readInstagramMedia(
  ctx: CoreCtx,
  platform: App.Platform | undefined,
  fileId: string,
) {
  const { runtime, policy } = await instagramRequestPolicy(ctx, platform);
  if (policy.mode === 'legacy') return null;
  const [binding] = await withOrgCore(ctx, (tx) => instagramMediaBinding(tx, ctx.tenantId, fileId));
  if (!binding) return null;
  return {
    runtime,
    policy,
    async bindingCurrent(tx: CoreTx) {
      const [latest] = await instagramMediaBinding(tx, ctx.tenantId, fileId);
      return latest?.post_id === binding.post_id;
    },
  };
}
