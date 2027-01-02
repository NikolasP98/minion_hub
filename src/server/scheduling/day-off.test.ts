import { describe, expect, it } from 'vitest';
import { localDateSpan } from './day-off';

const lima = { timezone: 'America/Lima' };
const span = (start: string, end: string, beforeBuffer = 0, afterBuffer = 0, resources = [lima]) =>
  localDateSpan(resources, new Date(start), new Date(end), { beforeBuffer, afterBuffer });

describe('localDateSpan', () => {
  it('uses the local day, not the UTC day', () => {
    // 20:00 to 21:00 on 7 January in Lima.
    expect(span('2030-01-08T01:00Z', '2030-01-08T02:00Z')).toEqual(['2030-01-07', '2030-01-07']);
  });

  it('includes the days the buffers reach', () => {
    // 00:15 to 23:45 on 7 January in Lima, with 30 minutes on each side.
    expect(span('2030-01-07T05:15Z', '2030-01-08T04:45Z', 30, 30)).toEqual([
      '2030-01-06',
      '2030-01-08',
    ]);
  });

  it('covers every resource when their time zones differ', () => {
    expect(
      span('2030-01-08T01:00Z', '2030-01-08T02:00Z', 0, 0, [lima, { timezone: 'Asia/Tokyo' }]),
    ).toEqual(['2030-01-07', '2030-01-08']);
  });
});
