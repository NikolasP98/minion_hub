-- A selected clinical control keeps the clinical case variant and access
-- policy. Its stable reference distinguishes the document in its receipt.
alter table public.clinic_print_requests add column clinical_control_key text
  check (clinical_control_key is null or (variant='case' and length(clinical_control_key) between 1 and 80));

create function public.clinic_completed_control_print(visit uuid, version integer, control_index integer, control_key text)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select exists(select from public.clinic_workflow_clinical_scope(visit) scope
    join public.clinic_workflow_cases w on w.org_id=scope.org_id and w.id=scope.id
    join public.crm_contacts c on c.id=scope.contact_id and c.org_id=scope.org_id::text and c.deleted_at is null
    where w.revision=version and control_index>=0
      and w.body#>>'{consultation,finalized}'='true'
      and w.body->'controls'->control_index->>'id'=control_key
      and w.body->'controls'->control_index->>'status'='completed'
      and pg_input_is_valid(w.body->'controls'->control_index->>'attendedAt','timestamptz'))
$$;
revoke all on function public.clinic_completed_control_print(uuid,integer,integer,text)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_completed_control_print(uuid,integer,integer,text) to app_ledger;

create policy clinic_print_select_completed_control on public.clinic_print_requests
  as restrictive for insert to app_ledger with check (
    clinical_control_key is null or public.clinic_completed_control_print(case_id,revision,entry_number,clinical_control_key)
  );
