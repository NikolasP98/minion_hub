/**
 * A link to one appointment goes through `bookingHref()` (the calendar the
 * viewer can open, with `?booking=`). The bookings LIST reads neither `focus`
 * nor `booking`, so a link there lands on the whole list, not the appointment.
 * `?contact=` and `?new=1` links to the list are legitimate and do not match.
 */
import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const BANNED = [/\/scheduling\/bookings\?(focus|booking)=/, /href="\/scheduling\/bookings"/];

describe('appointment links', () => {
  it('no .svelte file links one appointment to the bookings list', () => {
    const files = globSync('src/**/*.svelte');
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) =>
          BANNED.some((re) => re.test(line)) ? [`${file}:${i + 1}: ${line.trim()}`] : [],
        ),
    );
    expect(hits, 'use bookingHref() from $lib/components/scheduling/kit/booking-href').toEqual([]);
  });
});
