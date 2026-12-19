<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as datePicker from '@zag-js/date-picker';
  import { normalizeProps, useMachine } from '@zag-js/svelte';
  import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';
  import { appLocale } from '$lib/utils/format';
  import { iconSizes } from './icon-sizes';

  interface Props {
    inputId: string;
    value: string;
    min?: string | number | null;
    max?: string | number | null;
    disabled: boolean;
    readonly: boolean;
    onSelect: (value: string) => void;
    children: Snippet;
  }
  const { inputId, value, min, max, disabled, readonly, onSelect, children }: Props = $props();
  const uid = $props.id();

  function parseDate(text: unknown): datePicker.DateValue | undefined {
    if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return;
    try {
      return datePicker.parse(text);
    } catch {
      return;
    }
  }

  const service = useMachine(datePicker.machine, () => {
    const selected = parseDate(value);
    return {
      id: uid,
      locale: appLocale(),
      timeZone: 'UTC',
      ids: { input: () => inputId },
      format: (date: datePicker.DateValue) => date.toString(),
      value: selected ? [selected] : [],
      min: parseDate(min),
      max: parseDate(max),
      disabled,
      readOnly: readonly,
      minView: 'day',
      maxView: 'day',
      positioning: { placement: 'bottom-start' },
      translations: {
        content: m.date_input_calendar(),
        trigger: () => m.date_input_calendar(),
        prevTrigger: () => m.date_input_prev_month(),
        nextTrigger: () => m.date_input_next_month(),
        dayCell(day: datePicker.DayTableCellState) {
          const date = day.valueText;
          if (day.unavailable) return m.date_input_day_unavailable({ date });
          if (day.selected) return m.date_input_day_selected({ date });
          return m.date_input_day_choose({ date });
        },
        monthSelect: m.date_input_choose_month(),
        yearSelect: m.date_input_choose_year(),
        viewTrigger: () => m.date_input_calendar(),
        presetTrigger: ([start = '', end = '']: string[]) =>
          m.date_input_choose_range({ start, end }),
        clearTrigger: m.date_input_clear(),
        placeholder: () => ({
          day: 'dd',
          month: 'mm',
          year: appLocale() === 'es' ? 'aaaa' : 'yyyy',
        }),
      },
      onValueChange(details: datePicker.ValueChangeDetails) {
        onSelect(details.value[0]?.toString() ?? '');
      },
    } satisfies datePicker.Props;
  });
  const api = $derived(datePicker.connect(service, normalizeProps));
  const month = $derived(
    api.format(api.visibleRange.start, { month: 'long', year: 'numeric', timeZone: 'UTC' }),
  );
</script>

<div {...api.getRootProps()}>
  <div {...api.getControlProps()} class="date-control">
    {@render children()}
    <button
      {...api.getTriggerProps()}
      aria-controls={api.getTableProps().id}
      disabled={disabled || readonly}
      class="calendar-button"
    >
      <CalendarDays size={iconSizes.md} aria-hidden="true" />
    </button>
  </div>
  <div {...api.getPositionerProps()}>
    <div {...api.getContentProps()} class="calendar">
      <div class="month-bar">
        <button {...api.getPrevTriggerProps()} class="calendar-button">
          <ChevronLeft size={iconSizes.md} aria-hidden="true" />
        </button>
        <span id={`${uid}-month`} class="t-label">{month}</span>
        <button {...api.getNextTriggerProps()} class="calendar-button">
          <ChevronRight size={iconSizes.md} aria-hidden="true" />
        </button>
      </div>
      <table {...api.getTableProps()} aria-labelledby={`${uid}-month`}>
        <thead {...api.getTableHeadProps()}>
          <tr {...api.getTableRowProps()}>
            {#each api.weekDays as weekday (weekday.long)}
              <th {...api.getTableHeaderProps()} scope="col">
                {weekday.short}
              </th>
            {/each}
          </tr>
        </thead>
        <tbody {...api.getTableBodyProps()}>
          {#each api.weeks as week (week[0].toString())}
            <tr {...api.getTableRowProps()}>
              {#each week as day (day.toString())}
                <td {...api.getDayTableCellProps({ value: day })}>
                  <button
                    {...api.getDayTableCellTriggerProps({ value: day })}
                    type="button"
                    class="calendar-button day"
                  >
                    {day.day}
                  </button>
                </td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>
</div>

<style>
  .date-control,
  .month-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-control-gap);
  }
  .calendar {
    /* Zag copies the content's computed stacking layer to the positioner. */
    z-index: var(--layer-popover);
    background: var(--color-overlay);
    color: var(--color-text-primary);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    padding: var(--space-2);
    box-shadow: var(--shadow-overlay);
  }
  .calendar-button {
    color: var(--color-text-primary);
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    width: var(--control-height-md);
    height: var(--control-height-md);
    border-radius: var(--radius-sm);
  }
  .calendar-button[aria-disabled='true'],
  .calendar-button:disabled {
    color: var(--color-text-disabled);
  }
  .calendar-button:hover:not([aria-disabled='true'], :disabled) {
    background: var(--color-surface-3);
  }
  .calendar-button[data-selected] {
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
</style>
