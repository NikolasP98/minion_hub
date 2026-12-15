/**
 * Hub kill switch for spec 204 slice 3 (review X-m1). The custody, credential-replica and
 * operations routes answer 404, and the claim route ignores custody rows, unless
 * ACCOUNT_CUSTODY_ROUTES=1. Absent or any other value = off, so merging is inert and a DEV
 * experiment cannot write custody rows into a Hub that has not opted in. Turning it off
 * after rows exist returns every number to the legacy claim path.
 */
export function accountCustodyRoutesEnabled(): boolean {
  return process.env.ACCOUNT_CUSTODY_ROUTES === '1';
}
