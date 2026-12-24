<script lang="ts">
  import { fetchJson } from '$lib/api/fetch-json';
  import { Button, EmptyState } from '$lib/components/ui';
  import { AsyncBoundary, Sheet } from '$lib/components/ui/foundations';
  import { costTypeName, dayLabel } from '$lib/finance/cost-labels';
  import type { CostType } from '$lib/finance/cost-types';
  import * as m from '$lib/paraglide/messages';
  import { formatDate, formatMoney } from '$lib/utils/format';
  import type { TimelineItem } from '$server/services/activity.service';
  import type { CostView } from '$server/services/finance-costs.service';

  let { cost, types, onclose }: { cost: CostView; types: CostType[]; onclose: () => void } =
    $props();

  let request = $state(load());
  function load() {
    return fetchJson<TimelineItem[]>(`/api/finances/costs/${cost.id}/history`);
  }

  const STEP: Record<string, () => string> = {
    create: m.fin_costs_history_create,
    update: m.fin_costs_history_update,
    void: m.fin_costs_removed,
  };
  const FIELD: Record<string, () => string> = {
    typeId: m.fin_costs_col_cost,
    cadence: m.fin_costs_field_cadence,
    amount: m.fin_costs_col_amount,
    coversFrom: m.fin_costs_field_from,
    coversTo: m.fin_costs_field_to,
    note: m.fin_costs_field_note,
  };

  function value(field: string, raw: unknown): string {
    if (raw === null || raw === '') return '—';
    const text = String(raw);
    if (field === 'amount') return formatMoney(text, cost.currency);
    if (field === 'coversFrom' || field === 'coversTo') return dayLabel(text);
    if (field === 'typeId')
      return costTypeName(types.find((type) => type.id === text) ?? { id: text, label: '' });
    if (field === 'cadence')
      return text === 'monthly' ? m.fin_costs_cadence_monthly() : m.fin_costs_cadence_once();
    return text;
  }
</script>

<Sheet open title={m.fin_costs_history()} size="sm" {onclose}>
  {#await request}
    <AsyncBoundary state={{ kind: 'loading' }} />
  {:then items}
    <ol>
      {#each items as item (item.id)}
        <li>
          <strong class="t-label">{STEP[item.kind]?.() ?? item.kind}</strong>
          <span class="t-caption who">
            {item.actorName ?? m.fin_costs_history_nobody()} ·
            {formatDate(item.ts, {
              dateStyle: 'medium',
              timeStyle: 'short',
            })}
          </span>
          {#if item.kind !== 'void'}
            <dl>
              {#each (item.changes ?? []).filter((c) => c.old || c.new) as change (change.field)}
                <dt>{FIELD[change.field]?.() ?? change.field}</dt>
                <dd>
                  {#if item.kind === 'update'}{value(change.field, change.old)} →&nbsp;{/if}{value(
                    change.field,
                    change.new,
                  )}
                </dd>
              {/each}
            </dl>
          {/if}
        </li>
      {/each}
    </ol>
  {:catch}
    <EmptyState tone="error" compact title={m.fin_costs_history_failed()}>
      {#snippet action()}
        <Button variant="outline" onclick={() => (request = load())}>{m.common_retry()}</Button>
      {/snippet}
    </EmptyState>
  {/await}
</Sheet>

<style>
  ol {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding-bottom: var(--space-3);
    border-bottom: 1px solid var(--color-border-subtle);
  }
  .who,
  dt {
    color: var(--color-text-secondary);
  }
  dl {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--space-1) var(--space-3);
    margin: var(--space-1) 0 0;
    font-size: var(--font-size-caption);
  }
  dd {
    margin: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
</style>
