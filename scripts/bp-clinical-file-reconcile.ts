import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { ORG } from './bp-import';
import { requireClinicalFileLedger } from './bp-clinical-file-ledger';

const reference = z.string().trim().min(1).max(160);
const identity = {
  fileId: z.string().min(1).max(200),
  storageKey: z.string().min(1).max(2048),
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  evidenceRef: reference,
};
export const clinicalFileManifest = z.object({
  orgId: z.literal(ORG),
  operatorId: z.uuid(),
  approvalRef: reference,
  inventoryRef: reference,
  files: z
    .array(
      z.discriminatedUnion('decision', [
        z.object({ ...identity, decision: z.literal('clinical'), contactId: z.uuid() }),
        z.object({ ...identity, decision: z.literal('retired-clinical'), contactId: z.uuid() }),
        z.object({ ...identity, decision: z.literal('ordinary') }),
      ]),
    )
    .min(1),
});
type Manifest = z.infer<typeof clinicalFileManifest>;
class InventoryBlocked extends Error {}

export async function inspectClinicFileInventory(tx: postgres.TransactionSql) {
  await requireClinicalFileLedger(tx, false);
  return tx<
    {
      fileId: string;
      storageKey: string;
      sizeBytes: string;
      classified: boolean;
      held: boolean;
      retained: boolean;
    }[]
  >`select candidate.id "fileId",candidate.b2_file_key "storageKey",candidate.size_bytes::text "sizeBytes",
    candidate.registered_contact is not null classified,candidate.held,registered.retained_at is not null retained
    from clinic_cutover.legacy_file_candidates candidate
    left join clinic_cutover.legacy_clinical_files registered
      on registered.org_id=candidate.org_id and registered.file_id=candidate.id
    where candidate.org_id=${ORG} order by candidate.id`;
}

export async function reconcileClinicFileInventory(
  db: ReturnType<typeof postgres>,
  rawManifest: string,
  approvedDigest?: string,
) {
  const digest = createHash('sha256').update(rawManifest).digest('hex');
  const apply = approvedDigest !== undefined;
  if (apply && approvedDigest !== digest)
    throw new InventoryBlocked('Clinical file manifest approval mismatch');
  const manifest: Manifest = clinicalFileManifest.parse(JSON.parse(rawManifest));
  const requested = new Map(manifest.files.map((entry) => [entry.fileId, entry]));
  if (requested.size !== manifest.files.length)
    throw new InventoryBlocked('Duplicate clinical file decision');

  return db.begin(apply ? 'isolation level serializable read write' : 'read only', async (tx) => {
    await requireClinicalFileLedger(tx, apply);
    const candidates = await inspectClinicFileInventory(tx);
    if (candidates.some((file) => !requested.has(file.fileId)))
      throw new InventoryBlocked('Clinical file candidates are missing reviewed decisions');

    const contacts = manifest.files.flatMap((entry) =>
      'contactId' in entry ? [entry.contactId] : [],
    );
    if (apply && contacts.length)
      await tx`select id from public.crm_contacts where org_id=${ORG}
        and id=any(${tx.array(contacts)}::uuid[]) order by id for share`;

    // The approved inventory also names original files outside the discovery
    // heuristics. Verify all exact identities before changing any classification.
    const files = await tx<
      {
        id: string;
        key: string;
        size: string;
        content: string;
        category: string;
        contact: string | null;
        linked: boolean;
        retired: boolean;
        retained: boolean;
        historicContact: string | null;
      }[]
    >`select f.id,f.b2_file_key key,f.size_bytes::text size,f.content_type content,f.category,
        registered.contact_id contact,registered.retained_at is not null retained,
        original.deleted_at is not null and exists(select from public.attachment_file_state state
          where state.org_id=f.tenant_id::text and state.file_id=f.id and state.file_key=f.b2_file_key
            and state.state='active' and 'crm'=any(state.access_modules)) retired,
        historical.contact_id "historicContact",exists(
          select from public.attachment_links l
          join public.crm_contacts c on c.id=l.object_id and c.org_id=l.org_id and c.deleted_at is null
          join public.attachment_file_state state on state.file_id=f.id and state.org_id=l.org_id
            and state.file_key=f.b2_file_key and state.state='active'
          where l.org_id=f.tenant_id::text and l.file_id=f.id and l.object_type='crm_contact'
            and l.object_id=wanted."contactId"
        ) linked
      from jsonb_to_recordset(${JSON.stringify(manifest.files)}::text::jsonb) wanted("fileId" text,"contactId" uuid)
      join public.files f on f.tenant_id=${ORG} and f.id=wanted."fileId"
      left join clinic_cutover.legacy_clinical_files registered on registered.org_id=f.tenant_id and registered.file_id=f.id
      left join public.crm_contacts original on original.org_id=f.tenant_id::text and original.id=registered.contact_id
      left join clinic_cutover.legacy_retired_file_evidence historical
        on historical.org_id=f.tenant_id and historical.file_id=f.id
      order by f.id ${apply ? tx`for update of f` : tx``}`;
    const [operator] = await tx`select 1 from public.organization_members
      where organization_id=${ORG} and profile_id=${manifest.operatorId}`;
    if (!operator) throw new InventoryBlocked('Clinical file operator is outside the organization');
    if (files.length !== requested.size)
      throw new InventoryBlocked('Clinical file inventory has missing files');
    for (const file of files) {
      const entry = requested.get(file.id)!;
      if (file.key !== entry.storageKey || file.size !== String(entry.sizeBytes))
        throw new InventoryBlocked('Clinical file identity differs from approved inventory');
      if (entry.decision === 'ordinary') {
        if (file.contact || file.historicContact)
          throw new InventoryBlocked('A verified clinical file cannot be released as ordinary');
        continue;
      }
      if (
        (file.contact ?? file.historicContact) &&
        (file.contact ?? file.historicContact) !== entry.contactId
      )
        throw new InventoryBlocked('Clinical file already has another original contact');
      if (file.content !== 'application/pdf' || file.category !== 'attachment')
        throw new InventoryBlocked('Clinical file lacks a verified PDF identity');
      if (entry.decision === 'clinical') {
        if (!file.linked || file.retained)
          throw new InventoryBlocked('Clinical file lacks a verified active original attachment');
      } else if (!(
        file.retained ||
        (file.contact && file.retired) ||
        file.historicContact === entry.contactId
      )) {
        throw new InventoryBlocked('Clinical file lacks a verified retired original attachment');
      }
    }
    const classified = manifest.files.filter((entry) => entry.decision !== 'ordinary');
    const retained = classified.filter((entry) => entry.decision === 'retired-clinical').length;
    if (apply) {
      await tx`insert into clinic_cutover.legacy_clinical_files as registered(org_id,file_id,contact_id,retained_at)
        select ${ORG}::uuid,r."fileId",r."contactId",case when r.decision='retired-clinical' then now() end
          from jsonb_to_recordset(${JSON.stringify(classified)}::text::jsonb) r("fileId" text,"contactId" uuid,decision text)
        on conflict(org_id,file_id) do update set retained_at=excluded.retained_at
        where registered.contact_id=excluded.contact_id and registered.retained_at is null
          and excluded.retained_at is not null`;
      await tx`delete from clinic_cutover.legacy_file_holds where org_id=${ORG}
        and file_id=any(${tx.array([...requested.keys()])}::text[])`;
      const state = await tx<
        { fileId: string; contactId: string; retained: boolean }[]
      >`select file_id "fileId",contact_id "contactId",retained_at is not null retained
        from clinic_cutover.legacy_clinical_files where org_id=${ORG}
          and file_id=any(${tx.array([...requested.keys()])}::text[])`;
      const observed = new Map(state.map((file) => [file.fileId, file]));
      if (
        observed.size !== classified.length ||
        classified.some((file) => {
          const stored = observed.get(file.fileId);
          return (
            stored?.contactId !== file.contactId ||
            stored.retained !== (file.decision === 'retired-clinical')
          );
        })
      )
        throw new InventoryBlocked('Clinical file inventory readback mismatch');
      await tx`insert into clinic_cutover.legacy_file_inventory_receipts
          (org_id,manifest_digest,operator_id,approval_ref,inventory_ref,decisions)
        values (${ORG},${digest},${manifest.operatorId},${manifest.approvalRef},${manifest.inventoryRef},
          ${JSON.stringify(manifest.files)}::text::jsonb) on conflict do nothing`;
      const [receipt] = await tx`select 1 from clinic_cutover.legacy_file_inventory_receipts
        where org_id=${ORG} and manifest_digest=${digest} and operator_id=${manifest.operatorId}
          and approval_ref=${manifest.approvalRef} and inventory_ref=${manifest.inventoryRef}
          and decisions=${JSON.stringify(manifest.files)}::text::jsonb`;
      if (!receipt) throw new InventoryBlocked('Clinical file inventory receipt readback mismatch');
    }
    return {
      files: files.length,
      clinical: classified.length - retained,
      retained,
      ordinary: files.length - classified.length,
      applied: apply,
    };
  });
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const inventory = args.length === 1 && args[0] === '--inventory';
    const apply = args.length === 1 && args[0] === '--apply';
    if (args.length && !apply && !inventory)
      throw new InventoryBlocked('Unexpected file inventory arguments');
    if (apply && process.env.CI)
      throw new InventoryBlocked('File inventory apply requires an operator');
    const url = z.url().parse(process.env.SUPABASE_DB_URL);
    const path = z.string().min(1).parse(process.env.BP_CLINICAL_FILE_MANIFEST);
    const db = postgres(url, { max: 1, connect_timeout: 10, prepare: false, onnotice: () => {} });
    try {
      if (inventory) {
        const entries = await db.begin('read only', inspectClinicFileInventory);
        writeFileSync(path, JSON.stringify(entries, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(
          JSON.stringify({
            candidates: entries.length,
            held: entries.filter((entry) => entry.held).length,
          }),
        );
      } else {
        const approval = apply
          ? z
              .string()
              .regex(/^[0-9a-f]{64}$/)
              .parse(process.env.BP_CLINICAL_FILE_MANIFEST_SHA256)
          : undefined;
        console.log(
          JSON.stringify(
            await reconcileClinicFileInventory(db, readFileSync(path, 'utf8'), approval),
          ),
        );
      }
    } finally {
      await db.end();
    }
  } catch (cause) {
    console.error(
      cause instanceof InventoryBlocked
        ? cause.message
        : 'Clinical file reconciliation failed. Verify schema, inventory coverage, identities and approval.',
    );
    process.exitCode = 1;
  }
}
