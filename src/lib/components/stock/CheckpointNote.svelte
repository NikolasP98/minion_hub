<script lang="ts">
  import * as m from '$lib/paraglide/messages';
  import { formatDate } from '$lib/utils/format';

  let {
    countedAt,
    timeZone,
    item,
    count,
  }: {
    countedAt: string | Date;
    timeZone: string;
    item?: string;
    count: string;
  } = $props();

  const when = $derived(
    formatDate(countedAt, {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone,
    }),
  );
</script>

<span class="t-caption">
  {item
    ? m.sched_complete_checkpoint({ when, item })
    : m.stock_checkpoint_movement_note({ when, count })}
</span>
