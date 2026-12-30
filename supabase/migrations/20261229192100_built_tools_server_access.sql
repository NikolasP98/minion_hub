-- Built tools are managed by the Hub's scoped server database paths.
drop policy built_tools_access on public.built_tools;
revoke all privileges on table public.built_tools from anon, authenticated;
