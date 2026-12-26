import type postgres from 'postgres';

/**
 * Test only. The migrations give no role a way to write the cost journals, so activation is not
 * included in this change. This role stands in for the grant a later reviewed change will make:
 * the application role inherits INSERT under the same tenant, actor and draft rules.
 */
export async function installStockCostTestWriter(owner: postgres.Sql) {
  await owner.unsafe(`
    do $$ begin create role stk_cost_test_writer nologin;
    exception when duplicate_object or unique_violation then null; end $$;
    grant insert on public.stk_cost_restatement_drafts,public.stk_cost_activations,
      public.stk_cost_active_items,public.stk_cost_value_overlays to stk_cost_test_writer;
    create policy fixture_draft_insert on public.stk_cost_restatement_drafts for insert to stk_cost_test_writer
      with check (org_id=current_setting('app.current_org_id',true)
        and actor_id::text=current_setting('app.current_profile_id',true)
        and nullif(current_setting('app.simulation_role_key',true),'') is null);
    create policy fixture_activation_insert on public.stk_cost_activations for insert to stk_cost_test_writer
      with check (org_id=current_setting('app.current_org_id',true)
        and actor_id::text=current_setting('app.current_profile_id',true)
        and nullif(current_setting('app.simulation_role_key',true),'') is null
        and exists(select from public.stk_cost_restatement_drafts d
          where d.org_id=stk_cost_activations.org_id and d.id=stk_cost_activations.draft_id
            and d.actor_id=stk_cost_activations.actor_id
            and d.proposal->>'mode'='operational_history_preview_v4'));
    create policy fixture_item_insert on public.stk_cost_active_items for insert to stk_cost_test_writer
      with check (org_id=current_setting('app.current_org_id',true)
        and exists(select from public.stk_cost_activations a where a.org_id=stk_cost_active_items.org_id
          and a.id=stk_cost_active_items.activation_id
          and a.actor_id::text=current_setting('app.current_profile_id',true))
        and exists(select from public.stk_items i
          where i.org_id=stk_cost_active_items.org_id and i.id=stk_cost_active_items.item_id));
    create policy fixture_value_insert on public.stk_cost_value_overlays for insert to stk_cost_test_writer
      with check (org_id=current_setting('app.current_org_id',true)
        and exists(select from public.stk_cost_activations a where a.org_id=stk_cost_value_overlays.org_id
          and a.id=stk_cost_value_overlays.activation_id
          and a.actor_id::text=current_setting('app.current_profile_id',true)));
    grant stk_cost_test_writer to app_ledger with inherit true;
  `);
}
