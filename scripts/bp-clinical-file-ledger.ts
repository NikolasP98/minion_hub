import type { TransactionSql } from 'postgres';
import { ORG } from './bp-import';

export type ClinicalPdf = { fileId: string; contactId: string; sizeBytes: number };

export const fileNameFor = (snapshot: string) => `Historia clínica - copia app BP ${snapshot}.pdf`;
export const clinicalPdfKey = (fileId: string, snapshot: string) =>
  `${ORG}/attachments/${fileId}/${fileNameFor(snapshot)}`;

export async function requireClinicalFileLedger(tx: TransactionSql, lock: boolean) {
  const [schema] =
    await tx`select to_regclass('clinic_cutover.legacy_file_inventory_receipts') is not null
    and to_regclass('clinic_cutover.legacy_retired_file_evidence') is not null
    and to_regprocedure('clinic_cutover.classify_legacy_clinical_file(text,text,uuid,text,jsonb,text)')
      is not null as ready`;
  if (!schema?.ready) throw new Error('Clinical file classification migrations required');
  if (lock)
    await tx`select pg_advisory_xact_lock(hashtextextended(${'clinic-file-inventory:' + ORG},0))`;
}

/** Keep the active seats stable during a write. FOR SHARE conflicts with a
 * retirement's non-key UPDATE as well as a contact deletion. */
export async function assertActiveClinicalContacts(
  tx: TransactionSql,
  records: readonly Pick<ClinicalPdf, 'contactId'>[],
  lock: boolean,
) {
  const ids = [...new Set(records.map((record) => record.contactId))];
  if (!ids.length) return;
  const active = await tx`select id from public.crm_contacts
    where org_id=${ORG} and id=any(${tx.array(ids)}::uuid[]) and deleted_at is null
    order by id ${lock ? tx`for share` : tx``}`;
  if (active.length !== ids.length)
    throw new Error('An expected clinical contact is absent or retired');
}

export async function assertClinicalPdfReadback(
  tx: TransactionSql,
  records: readonly ClinicalPdf[],
  snapshot: string,
) {
  if (!records.length) return;
  const expected = records.map((record) => ({
    ...record,
    storageKey: clinicalPdfKey(record.fileId, snapshot),
  }));
  const [result] = await tx`select count(*)::int as verified
    from jsonb_to_recordset(${JSON.stringify(expected)}::text::jsonb)
      wanted("fileId" text,"contactId" uuid,"sizeBytes" bigint,"storageKey" text)
    join public.files f on f.tenant_id=${ORG} and f.id=wanted."fileId"
      and f.size_bytes=wanted."sizeBytes" and f.b2_file_key=wanted."storageKey"
      and f.content_type='application/pdf' and f.category='attachment'
    join clinic_cutover.legacy_clinical_files classified on classified.org_id=f.tenant_id
      and classified.file_id=f.id and classified.contact_id=wanted."contactId"
      and classified.retained_at is null
    join public.crm_contacts c on c.org_id=f.tenant_id::text and c.id=classified.contact_id
      and c.deleted_at is null
    join public.attachment_file_state s on s.org_id=f.tenant_id::text and s.file_id=f.id
      and s.file_key=f.b2_file_key and s.state='active' and 'crm'=any(s.access_modules)
    join public.attachment_links l on l.org_id=f.tenant_id::text and l.file_id=f.id
      and l.object_type='crm_contact' and l.object_id=classified.contact_id`;
  if (result?.verified !== records.length)
    throw new Error('Clinical PDF classification or original attachment readback failed');
}

export async function recordImportedClinicalPdfs(
  tx: TransactionSql,
  records: readonly ClinicalPdf[],
  snapshot: string,
  actor: string,
) {
  await assertActiveClinicalContacts(tx, records, true);
  const actorName = `Importación app clínica BP (copia ${snapshot.split('-').reverse().join('/')})`;
  for (const record of records) {
    const { fileId, contactId, sizeBytes } = record;
    const key = clinicalPdfKey(fileId, snapshot);
    const changes = JSON.stringify([
      { field: 'fileId', label: 'Attachment', old: null, new: fileId },
    ]);
    await tx`insert into public.files(id,tenant_id,uploaded_by,b2_file_key,file_name,content_type,size_bytes,category)
      values (${fileId},${ORG},${actor},${key},${fileNameFor(snapshot)},'application/pdf',${sizeBytes},'attachment')`;
    await tx`insert into public.attachment_file_state(file_id,org_id,file_key,access_modules)
      values (${fileId},${ORG},${key},array['crm'])`;
    await tx`insert into public.attachment_links(org_id,file_id,object_type,object_id)
      values (${ORG},${fileId},'crm_contact',${contactId})`;
    await tx`insert into public.doc_audit_log(org_id,ref_type,ref_id,op,changes,actor_id,actor_name)
      values (${ORG},'crm_contact',${contactId},'attachment.link',${changes}::text::jsonb,${actor},${actorName})`;
    await tx`select clinic_cutover.classify_legacy_clinical_file(
      ${ORG},'crm_contact',${contactId}::uuid,'attachment.link',${changes}::text::jsonb,${actorName}
    )`;
  }
  await assertClinicalPdfReadback(tx, records, snapshot);
}
