import { describe, expect, it } from 'vitest';
import { bookingDayCutoff, calendarPresentationStatus } from './booking-lifecycle';

describe('appointment lifecycle calendar projection', () => {
  const visit = { status: 'accepted', start: '2026-11-14T17:00:00Z' };

  it('projects a past open appointment from Lima midnight, before the clock writes', () => {
    expect(calendarPresentationStatus(visit, '2026-11-14', 'America/Lima', true)).toBe('accepted');
    expect(calendarPresentationStatus(visit, '2026-11-15', 'America/Lima', true)).toBe('to_close');
    expect(calendarPresentationStatus(visit, '2026-11-15', 'America/Lima', false)).toBe('accepted');
  });

  it.each(['completed', 'cancelled', 'no_show', 'rejected', 'to_close', 'unknown'])(
    'keeps %s unchanged',
    (status) => {
      expect(
        calendarPresentationStatus({ ...visit, status }, '2026-11-15', 'America/Lima', true),
      ).toBe(status);
    },
  );

  it('keeps a pending appointment on its own calendar day', () => {
    const appointment = { start: '2026-11-15T05:00:00.000Z', status: 'pending' };
    expect(calendarPresentationStatus(appointment, '2026-11-15', 'America/Lima', true)).toBe(
      'pending',
    );
  });

  it('uses each date’s actual offset, including the Madrid DST change', () => {
    expect(bookingDayCutoff(new Date('2026-03-29T22:00:00Z'), 'Europe/Madrid')?.toISOString()).toBe(
      '2026-03-29T22:00:00.000Z',
    );
    expect(bookingDayCutoff(new Date('2026-03-29T21:59:59Z'), 'Europe/Madrid')?.toISOString()).toBe(
      '2026-03-28T23:00:00.000Z',
    );
  });
});
