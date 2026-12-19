import type { PeekState } from '../peek.svelte';

/** Reactive stand-in for `page.state.peek` + `updated.current` (RecordPeek stale-build test). */
export const stalePeekHarness = $state<{ peek: PeekState | undefined; updated: boolean }>({
  peek: undefined,
  updated: false,
});
