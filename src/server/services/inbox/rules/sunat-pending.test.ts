import { describe, it, expect } from 'vitest';
import { summarizeSunatPending } from './sunat-pending';

const methods = [
  { id: 'card', sunat: true },
  { id: 'cash', sunat: false },
];

describe('summarizeSunatPending (spec 148 S2)', () => {
  it('splits rejected from not-yet-sent and keeps the latest SUNAT message', () => {
    expect(
      summarizeSunatPending(
        [
          { lastStatus: 'error', lastMessage: 'Client.3105 tributo', methods: ['card'] },
          { lastStatus: 'rejected', lastMessage: 'otro', methods: ['card'] },
          { lastStatus: null, lastMessage: null, methods: ['card'] },
          { lastStatus: 'pending', lastMessage: null, methods: ['card'] },
        ],
        methods,
      ),
    ).toEqual({ rejected: 2, pending: 2, lastMessage: 'Client.3105 tributo' });
  });

  it('ignores tickets a non-declared tender keeps out of SUNAT', () => {
    expect(
      summarizeSunatPending(
        [
          { lastStatus: null, lastMessage: null, methods: ['cash'] },
          { lastStatus: null, lastMessage: null, methods: ['card', 'cash'] },
        ],
        methods,
      ),
    ).toEqual({ rejected: 0, pending: 0, lastMessage: null });
  });
});
