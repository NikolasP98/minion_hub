import { createHash } from 'node:crypto';
import { customPageDocument } from '$lib/custom-pages/document';

export const QA_LOANS_MODULE = 'qa-loans';
export const QA_LOANS_PATH = '/home/loans-qa';
export const QA_LOANS_TITLE = 'Loans overview';
export const QA_LOANS_DOCUMENT = customPageDocument.parse({
  components: [
    {
      id: 'status',
      kind: 'select',
      label: 'Status',
      options: ['paid', 'partial', 'pending', 'void'],
    },
    {
      id: 'loans',
      kind: 'table',
      label: 'Synthetic invoices',
      dataset: 'finance.invoices',
      columns: ['number', 'issued_at', 'total', 'status'],
      filter: { kind: 'filterEq', componentId: 'status', column: 'status' },
    },
  ],
  actions: [],
});

export const QA_LOANS_ARTIFACT = JSON.stringify(QA_LOANS_DOCUMENT);
export const QA_LOANS_RELEASE = {
  version: '1',
  digest: createHash('sha256').update(QA_LOANS_ARTIFACT).digest('hex'),
};

interface FixtureApproval {
  visibility: string;
  version: string;
  digest: string;
  approved_by: string | null;
  approved_at: Date | null;
  revoked_at: Date | null;
}

export function isSupportedQaLoansRelease(approval: FixtureApproval): boolean {
  return (
    approval.version === QA_LOANS_RELEASE.version &&
    approval.digest === QA_LOANS_RELEASE.digest &&
    !!approval.approved_by &&
    !!approval.approved_at &&
    !approval.revoked_at
  );
}

export function isApprovedQaLoansInstall(approval: FixtureApproval | undefined): boolean {
  return !!approval && approval.visibility === 'shown' && isSupportedQaLoansRelease(approval);
}
