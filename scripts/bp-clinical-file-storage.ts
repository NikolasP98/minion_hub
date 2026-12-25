import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { BlobStorageDriver } from '../src/server/storage/blob';
import {
  assertActiveClinicalContacts,
  clinicalPdfKey,
  recordImportedClinicalPdfs,
  type ClinicalPdf,
} from './bp-clinical-file-ledger';

type ClinicalStorage = Pick<BlobStorageDriver, 'put' | 'head' | 'delete' | 'getSignedUrl'>;

// A valid blank page, encoded as ASCII so the PDF offsets are stable.
const probePdf = new TextEncoder().encode(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 20 20] /Resources << >> >>\nendobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n201\n%%EOF\n',
);

export async function importClinicalPdfBatch(
  tx: TransactionSql,
  batch: readonly (ClinicalPdf & { bytes: Uint8Array })[],
  snapshot: string,
  actor: string,
  storage: ClinicalStorage,
  requestFetch: typeof fetch,
) {
  if (!batch.length) return;
  await assertActiveClinicalContacts(tx, batch, false);

  // Use the clinical key builder, MIME and the driver's actual object URL.
  // No authentication from the signed URL goes to the anonymous request.
  const probe = clinicalPdfKey(randomUUID(), snapshot);
  try {
    await storage.put(probe, probePdf, 'application/pdf');
    const stored = await storage.head(probe);
    if (stored?.size !== probePdf.byteLength || stored.contentType !== 'application/pdf')
      throw new Error('Clinical storage probe did not match the uploaded PDF');
    const anonymousUrl = new URL(await storage.getSignedUrl(probe, 60));
    anonymousUrl.search = '';
    anonymousUrl.hash = '';
    const result = await requestFetch(anonymousUrl, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    await result.body?.cancel().catch(() => {});
    if (result.status !== 401 && result.status !== 403)
      throw new Error('Clinical storage did not deny anonymous access');
  } finally {
    await storage.delete(probe);
  }

  // Recheck after the probe and retain the contact locks through upload and
  // ledger commit. If retirement committed first, no patient bytes are sent.
  await assertActiveClinicalContacts(tx, batch, true);
  for (const file of batch) {
    await storage.put(clinicalPdfKey(file.fileId, snapshot), file.bytes, 'application/pdf');
  }
  await recordImportedClinicalPdfs(tx, batch, snapshot, actor);
  for (const file of batch) {
    const object = await storage.head(clinicalPdfKey(file.fileId, snapshot));
    if (object?.size !== file.bytes.byteLength)
      throw new Error('Clinical PDF storage verification failed');
  }
}
