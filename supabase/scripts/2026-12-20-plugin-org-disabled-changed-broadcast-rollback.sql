-- Run in one transaction. Removes the hint while preserving the switches and org revision trigger.
drop trigger if exists plugin_org_disabled_changed_broadcast on public.plugin_org_disabled;
drop function if exists public.hub_broadcast_plugin_org_disabled_changed();
