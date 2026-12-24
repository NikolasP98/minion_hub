import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { syntheticStockDeploymentPin } from '../test-utils/stock-cost-deployment-test-pin';
import {
  assertCostReaderCoverage,
  costReaderProtocol,
  requiredCostReaders,
} from './stock-cost-activation.contract';
const complete = {
  protocol: costReaderProtocol,
  releaseRef: 'b'.repeat(40),
  readers: requiredCostReaders
    .slice()
    .sort((a, b) => a.localeCompare(b, 'en'))
    .map((id) => ({ id, proofSha256: 'a'.repeat(64) })),
};
const ref = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const deployed = syntheticStockDeploymentPin(complete.releaseRef, ref(complete));
describe('stock cost activation coverage', () => {
  it('requires the reviewed digest even with all modules present', () => {
    expect(assertCostReaderCoverage(complete, ref(complete), deployed)).toEqual(complete);
    expect(() => assertCostReaderCoverage(complete, 'f'.repeat(64), deployed)).toThrow(
      'reader_coverage',
    );
  });
  it('refuses a self-attested manifest, even when it is complete and correctly hashed', () => {
    expect(() => assertCostReaderCoverage(complete, ref(complete))).toThrow('reader_coverage');
    expect(() => assertCostReaderCoverage(complete, ref(complete), { ...deployed })).toThrow(
      'reader_coverage',
    );
    expect(() =>
      assertCostReaderCoverage(
        complete,
        ref(complete),
        syntheticStockDeploymentPin('c'.repeat(40), ref(complete)),
      ),
    ).toThrow('reader_coverage');
  });
  it.each(requiredCostReaders)('rejects even a correctly hashed manifest missing %s', (id) => {
    const omitted = { ...complete, readers: complete.readers.filter((r) => r.id !== id) };
    expect(() =>
      assertCostReaderCoverage(
        omitted,
        ref(omitted),
        syntheticStockDeploymentPin(complete.releaseRef, ref(omitted)),
      ),
    ).toThrow('reader_coverage');
  });
});
