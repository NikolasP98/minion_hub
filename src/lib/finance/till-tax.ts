/** The tax inside a till price that already includes it. In and out in cents, per sale. */
export const taxInPrice = (cents: number, taxRate: number): number =>
  cents - Math.round(cents / (1 + taxRate));
