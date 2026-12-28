<script lang="ts">
  import { onDestroy } from 'svelte';
  import { ConfirmDialog } from '$lib/components/ui/foundations';
  import * as m from '$lib/paraglide/messages';
  import { appLocale } from '$lib/utils/format';
  import type { ClosureWarning } from './closure-confirmation';

  let { timeZone }: { timeZone: string } = $props();
  let warning = $state<{ closures: ClosureWarning[]; answer: (confirmed: boolean) => void } | null>(
    null,
  );

  const formatter = $derived(
    new Intl.DateTimeFormat(appLocale(), { timeZone, dateStyle: 'medium', timeStyle: 'short' }),
  );

  export async function ask(closures: ClosureWarning[]) {
    if (warning) return false;
    return new Promise<boolean>((answer) => {
      warning = { closures, answer };
    });
  }

  function settle(confirmed: boolean) {
    const pending = warning;
    warning = null;
    pending?.answer(confirmed);
  }

  onDestroy(() => settle(false));
</script>

{#if warning}
  {@const activeWarning = warning}
  <ConfirmDialog
    open
    title={m.cal_closure_title()}
    message={m.sched_agenda_closed_staff()}
    confirmLabel={m.sched_agenda_closed_continue()}
    failureMessage={m.sched_write_failed()}
    onconfirm={() => settle(true)}
    onclose={() => settle(false)}
  >
    {#snippet details()}
      <ul>
        {#each activeWarning.closures as closure (closure.id)}
          <li>
            {formatter.formatRange(new Date(closure.start), new Date(closure.end))} · {closure.reason}
          </li>
        {/each}
      </ul>
    {/snippet}
  </ConfirmDialog>
{/if}
