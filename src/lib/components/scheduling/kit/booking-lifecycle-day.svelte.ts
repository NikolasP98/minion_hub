import { untrack } from 'svelte';
import { todayIn } from '../calendar-window';

/** One minute-aligned local-day clock for alternate calendar views and filters. */
export function createBookingLifecycleDay(enabled: () => boolean, zone: () => string) {
  const read = () => (enabled() ? todayIn(zone()) : undefined);
  let day = $state(untrack(read));
  $effect(() => {
    const initial = read();
    day = initial;
    if (initial === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      day = read();
      timer = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    };
    tick();
    return () => clearTimeout(timer);
  });
  return {
    get day() {
      return day;
    },
  };
}
