import { describe, expect, it } from 'vitest';
import { createInstagramIntent, verifyInstagramIntent } from './instagram-intent';

const key = 'qualification-test-key-at-least-32-bytes';
const scope = { orgId: 'alpha', viewerScope: 'manager-one' };
const renderedAt = 1_000_000;

describe('Instagram settings intent', () => {
  const signed = createInstagramIntent(scope, 0, key, renderedAt)!;

  it('returns only the signed revision for the matching tenant and viewer', () => {
    expect(verifyInstagramIntent(signed, scope, key, renderedAt + 1)).toEqual({ revision: 0 });
    expect(verifyInstagramIntent(signed, { ...scope, orgId: 'beta' }, key, renderedAt)).toBeNull();
    expect(
      verifyInstagramIntent(signed, { ...scope, viewerScope: 'manager-two' }, key, renderedAt),
    ).toBeNull();
  });

  it('fails closed on expiration, tampering and missing authority', () => {
    expect(verifyInstagramIntent(signed, scope, key, renderedAt + 300_000)).toBeNull();
    expect(verifyInstagramIntent(`x${signed}`, scope, key, renderedAt)).toBeNull();
    expect(verifyInstagramIntent(`${signed}.suffix`, scope, key, renderedAt)).toBeNull();
    expect(verifyInstagramIntent(signed, scope, '', renderedAt)).toBeNull();
    expect(createInstagramIntent(scope, 0, 'dev', renderedAt)).toBeNull();
  });
});
