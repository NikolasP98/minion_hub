import assert from 'node:assert/strict';
import type { Sql } from 'postgres';

export async function assertPackageMetadataPrivileges(sql: Sql): Promise<void> {
  const rows = await sql<{ object: string; role: string; privileges: string }[]>`
    WITH grants AS (
      SELECT c.relname::text AS object, acl.grantee, acl.privilege_type, acl.is_grantable
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
      WHERE c.oid IN ('public.org_package_graphs'::regclass, 'public.org_package_operations'::regclass)
        AND acl.grantee <> c.relowner
      UNION ALL
      SELECT p.proname || '(' || oidvectortypes(p.proargtypes) || ')',
             acl.grantee, acl.privilege_type, acl.is_grantable
      FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      WHERE p.oid IN (
        'public.package_metadata_contracts_valid(jsonb)'::regprocedure,
        'public.package_metadata_graph_guard()'::regprocedure,
        'public.package_metadata_immutable()'::regprocedure,
        'public.package_metadata_operation_stamp()'::regprocedure,
        'public.package_metadata_commit_guard()'::regprocedure
      ) AND acl.grantee <> p.proowner
    )
    SELECT object, coalesce(r.rolname::text, 'PUBLIC') AS role,
           string_agg(
             privilege_type || CASE WHEN is_grantable THEN ' WITH GRANT OPTION' ELSE '' END,
             ', ' ORDER BY privilege_type
           ) AS privileges
    FROM grants g LEFT JOIN pg_roles r ON r.oid = g.grantee
    GROUP BY object, role
    ORDER BY object, role`;

  assert.deepEqual(
    rows.map(({ object, role, privileges }) => `${object}: ${role} ${privileges}`),
    [
      'org_package_graphs: package_metadata_reader SELECT',
      'org_package_graphs: package_metadata_writer INSERT, SELECT, UPDATE',
      'org_package_operations: package_metadata_reader SELECT',
      'org_package_operations: package_metadata_writer INSERT, SELECT',
      'package_metadata_contracts_valid(jsonb): package_metadata_reader EXECUTE',
      'package_metadata_contracts_valid(jsonb): package_metadata_writer EXECUTE',
    ],
    'only the two package roles hold any package metadata privilege',
  );
}
