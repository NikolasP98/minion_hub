import { decimalToMinorExact, type DecimalInput } from '$lib/money/decimal';

/** Checkout has no submitted sale row yet. The two catalog quotes can corroborate
 * the cart's explicit unit basis, but cannot overwrite it or its discounts. */
export function sameCheckoutServiceBasis(
  original: DecimalInput | null,
  replacement: DecimalInput | null,
  agreed: DecimalInput | null,
): boolean {
  if (original === null || replacement === null || agreed === null) return false;
  try {
    const frozen = decimalToMinorExact(agreed);
    return (
      frozen >= 0n &&
      decimalToMinorExact(original) === frozen &&
      decimalToMinorExact(replacement) === frozen
    );
  } catch {
    return false;
  }
}
