REVOKE ALL ON public.org_package_graphs, public.org_package_operations FROM service_role;

REVOKE ALL ON FUNCTION public.package_metadata_contracts_valid(jsonb),
  public.package_metadata_graph_guard(), public.package_metadata_immutable(),
  public.package_metadata_operation_stamp(), public.package_metadata_commit_guard()
  FROM anon, authenticated, service_role;
