import { describe, expect, it } from 'vitest';
import { load } from './+page.server';

describe('Marketplace catalog entry', () => {
  it.each(['/marketplace', '/en/marketplace', '/es/marketplace', '/es/marketplace/'])(
    'resolves %s before client mounting and preserves its locale',
    (path) => {
      const event = { url: new URL(path, 'http://127.0.0.1:5199') } as Parameters<typeof load>[0];
      expect(() => load(event)).toThrow(
        expect.objectContaining({
          status: 303,
          location: `${path.replace(/\/$/, '')}/plugins`,
        }),
      );
    },
  );
});
