<script lang="ts">
  import { untrack } from 'svelte';
  import { Plus } from 'lucide-svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import { Banner, Button, iconSizes, Input, SegmentedControl, Toggle } from '$lib/components/ui';
  import { Sheet } from '$lib/components/ui/foundations';
  import { costErrorText } from '$lib/finance/cost-errors';
  import { costTypeName } from '$lib/finance/cost-labels';
  import { isBuiltInCostType, type CostType } from '$lib/finance/cost-types';
  import * as m from '$lib/paraglide/messages';

  // Mounted per opening, so the rows seed once.
  let { types, onsaved, onclose }: { types: CostType[]; onsaved: () => void; onclose: () => void } =
    $props();

  type Row = Omit<CostType, 'id'> & { id?: string };
  let rows = $state<Row[]>(untrack(() => types.map((type) => ({ ...type }))));
  let saving = $state(false);
  let failure = $state('');

  const named = (row: Row) => !!row.label.trim() || (!!row.id && isBuiltInCostType(row.id));
  const canSave = $derived(rows.every(named));

  async function save() {
    if (!canSave || saving) return;
    saving = true;
    failure = '';
    try {
      await fetchJson('/api/finances/costs/types', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ types: rows }),
      });
    } catch (e) {
      failure = costErrorText(e).text;
      return;
    } finally {
      saving = false;
    }
    onclose();
    onsaved();
  }
</script>

<Sheet open title={m.fin_costs_types()} description={m.fin_costs_types_hint()} size="md" {onclose}>
  <ul class="types">
    {#each rows as row, i (i)}
      <li>
        <Input
          label={m.fin_costs_type_name()}
          maxlength={60}
          autocomplete="off"
          placeholder={row.id ? costTypeName({ id: row.id, label: '' }) : undefined}
          bind:value={row.label}
        />
        <div class="choices">
          <SegmentedControl
            aria-label={m.fin_costs_type_kind()}
            value={row.kind}
            items={[
              { value: 'fixed', label: m.fin_costs_kind_fixed() },
              { value: 'variable', label: m.fin_costs_kind_variable() },
            ]}
            onValueChange={(value) => (row.kind = value as CostType['kind'])}
          />
          <Toggle label={m.fin_costs_type_enabled()} size="sm" bind:checked={row.enabled} />
        </div>
      </li>
    {/each}
  </ul>
  <Button
    variant="outline"
    size="sm"
    disabled={rows.length >= 40}
    onclick={() => rows.push({ label: '', kind: 'fixed', enabled: true })}
  >
    {#snippet icon()}<Plus size={iconSizes.sm} />{/snippet}
    {m.fin_costs_type_add()}
  </Button>
  {#if failure}
    <Banner tone="danger" urgent ariaLabel={m.common_error()} class="mt-4">{failure}</Banner>
  {/if}
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={onclose}>{m.common_cancel()}</Button>
    <Button variant="primary" disabled={!canSave} loading={saving} onclick={save}>
      {m.common_save()}
    </Button>
  {/snippet}
</Sheet>

<style>
  .types {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    margin: 0 0 var(--space-4);
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding-bottom: var(--space-4);
    border-bottom: 1px solid var(--color-border-subtle);
  }
  .choices {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
</style>
