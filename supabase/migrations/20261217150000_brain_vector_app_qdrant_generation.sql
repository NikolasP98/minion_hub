-- Meta spec 206 build B: name the active Qdrant-owned vector generation for the app role.
-- The Hub uses it to tell a chunk whose in-table vector was cleared because Qdrant holds its
-- current content from a chunk that still needs embedding. Expand-only: one new read-only
-- function, same shape and grants as brain_vector_app_generation_mode().
create or replace function public.brain_vector_app_qdrant_generation()
returns text
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select generation.generation
  from public.brain_vector_generations generation
  where generation.is_active and generation.storage_mode = 'qdrant'
  limit 1;
$$;
revoke all on function public.brain_vector_app_qdrant_generation()
  from public, anon, authenticated;
grant execute on function public.brain_vector_app_qdrant_generation() to app_ledger;
