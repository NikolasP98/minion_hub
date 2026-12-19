<script lang="ts">
  import { TimeInput } from '$lib/components/ui';
  /**
   * 7-day weekly hours editor (Sun–Sat): one row per weekday with an enable
   * toggle and start/end times. Parent owns the `week` model + persistence;
   * shared by the resource AvailabilityEditor and the per-service schedule in
   * EventTypeEditor.
   */
  import * as m from '$lib/paraglide/messages';
  import { weekdayLabels } from '$lib/utils/format';

  type DayState = { enabled: boolean; start: string; end: string };
  let { week = $bindable() }: { week: DayState[] } = $props();

  // Index 0 = Sunday (the `AvailabilityRule.days` convention the parent builds
  // `week` with). `$derived`, not a module constant: a module-scope format call
  // SSR-bakes one locale, which is how this row ended up reading English under
  // an otherwise Spanish `/scheduling/resources`.
  const dayLabels = $derived(weekdayLabels());
</script>

<div class="week">
  {#each week as d, i (i)}
    <div class="day-row">
      <label class="day-toggle">
        <input type="checkbox" bind:checked={d.enabled} />
        <span>{dayLabels[i]}</span>
      </label>
      {#if d.enabled}
        <TimeInput
          presentation="bare"
          bind:value={d.start}
          class="time-in"
          aria-label={m.sched_start()}
        />
        <span class="dash">–</span>
        <TimeInput
          presentation="bare"
          bind:value={d.end}
          class="time-in"
          aria-label={m.sched_end()}
        />
      {:else}
        <span class="t-caption off">—</span>
      {/if}
    </div>
  {/each}
</div>

<style>
  .week {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .day-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: 28px;
  }
  .day-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    width: 64px;
    font-size: var(--font-size-body);
    cursor: pointer;
  }
  .day-row :global(.time-in) {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    padding: var(--space-0-5) var(--space-2);
    background: var(--color-card);
    font-size: var(--font-size-body);
  }
  .dash {
    color: var(--color-muted-foreground);
  }
  .off {
    opacity: 0.5;
  }
</style>
