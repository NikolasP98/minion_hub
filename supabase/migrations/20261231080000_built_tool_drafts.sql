-- Additive: existing tool rows and the published loader keep their current shape.
create table public.built_tool_drafts (
  tool_id text primary key references public.built_tools(id) on delete cascade,
  revision text not null,
  content jsonb
);

alter table public.built_tool_drafts enable row level security;
alter table public.built_tool_drafts force row level security;

revoke all on public.built_tool_drafts from public, anon, authenticated;
grant select, insert, update, delete on public.built_tool_drafts to app_ledger;

create policy built_tool_drafts_org on public.built_tool_drafts to app_ledger
  using (exists (
    select 1 from public.built_tools as tool
    where tool.id = built_tool_drafts.tool_id
      and tool.tenant_id::text = current_setting('app.current_org_id', true)
  ))
  with check (exists (
    select 1 from public.built_tools as tool
    where tool.id = built_tool_drafts.tool_id
      and tool.tenant_id::text = current_setting('app.current_org_id', true)
  ));
