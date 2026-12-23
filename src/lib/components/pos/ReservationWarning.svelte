<script lang="ts">
  /**
   * Asks before a second reservation is charged to a client who already paid
   * for one and has not used it. It warns, it never blocks: no answer from the
   * server means the sale goes on.
   */
  import * as m from '$lib/paraglide/messages';
  import { formatDate, formatMoney } from '$lib/utils/format';
  import { ConfirmDialog } from '$lib/components/ui/foundations';
  import { checkUnusedReservation, type UnusedReservation } from './reservation-check';

  let { timeZone }: { timeZone?: string } = $props();

  let open = $state(false);
  let found = $state<UnusedReservation | null>(null);
  let answer: ((go: boolean) => void) | null = null;
  // Asked once per reservation found: retrying the same charge does not ask again.
  let accepted: string | null = null;

  const zone = $derived(timeZone ? { timeZone } : {});
  const message = $derived.by(() => {
    if (!found) return '';
    const paid = {
      amount: formatMoney(found.amount, found.currency),
      paid: formatDate(found.paidAt, { day: 'numeric', month: 'short', ...zone }),
    };
    if (!found.visitAt) return m.pos_reservation_unused_no_visit(paid);
    const visit = formatDate(found.visitAt, {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...zone,
    });
    return m.pos_reservation_unused({ ...paid, visit });
  });

  /** True when the charge may go on. Never throws. */
  export async function passes(
    cart: Parameters<typeof checkUnusedReservation>[0],
  ): Promise<boolean> {
    const hit = await checkUnusedReservation(cart);
    if (!hit || JSON.stringify(hit) === accepted) return true;
    found = hit;
    open = true;
    return new Promise((resolve) => (answer = resolve));
  }

  function settle(go: boolean) {
    if (go) accepted = JSON.stringify(found);
    answer?.(go);
    answer = null;
  }
</script>

<ConfirmDialog
  bind:open
  title={m.pos_reservation_unused_title()}
  {message}
  confirmLabel={m.pos_stock_shortfall_charge_anyway()}
  failureMessage=""
  onconfirm={() => {}}
  onconfirmed={() => settle(true)}
  onclose={() => settle(false)}
/>
