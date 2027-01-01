import type { revenueSeries, topProducts } from './finance.service';

type RevenueBucket = Awaited<ReturnType<typeof revenueSeries>>[number];

/** Project a revenue series for the viewer. */
export function maskFinanceSeries<T extends 0 | null>(
  series: readonly RevenueBucket[],
  maskedAmount: T,
) {
  return series.map(({ bucket, invoices, revenue, voided, tax }) => ({
    bucket,
    invoices,
    revenue,
    voided,
    tax,
    opCost: maskedAmount,
    discount: maskedAmount,
    gross: maskedAmount,
    sensitiveMasked: true as const,
  }));
}

type Product = Awaited<ReturnType<typeof topProducts>>[number];
type ProductQuantity = Pick<Product, 'productId' | 'code' | 'name' | 'qty' | 'lines'> & {
  revenue?: never;
};

/** Project the quantity breakdown for the viewer. */
export function financeProductQuantities(products: readonly Product[]): ProductQuantity[] {
  return products.map(({ productId, code, name, qty, lines }) => ({
    productId,
    code,
    name,
    qty,
    lines,
  }));
}
