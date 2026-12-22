import type { TransactionSql } from 'postgres';
import { ORG } from './bp-import';

export async function requireClinicalFileLedger(tx: TransactionSql, lock: boolean) {
  const [schema] =
    await tx`select to_regclass('clinic_cutover.legacy_file_inventory_receipts') is not null
    and to_regprocedure('clinic_cutover.classify_legacy_clinical_file(text,text,uuid,text,jsonb,text)')
      is not null as ready`;
  if (!schema?.ready) throw new Error('Clinical file classification migrations required');
  if (lock)
    await tx`select pg_advisory_xact_lock(hashtextextended(${'clinic-file-inventory:' + ORG},0))`;
}
