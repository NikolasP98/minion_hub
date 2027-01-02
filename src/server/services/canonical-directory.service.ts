import { getPgClient } from '$server/db/pg-pool';

export interface CanonicalProfile {
  id: string;
  email: string | null;
  display_name: string | null;
  role: string | null;
  avatar_url: string | null;
  created_at: string | null;
  username: string | null;
  /** First-run user onboarding marker; null = the flow has not run yet. */
  onboarded_at: string | null;
}

export interface CanonicalOrganizationMembership {
  id: string;
  name: string;
  slug: string | null;
  kind: string | null;
  role: string;
  /** First-run org onboarding marker; null = the flow has not run yet. */
  onboarded_at: string | null;
  /** Hub name for branding; only `loadCanonicalDirectory` reads it. */
  hub_name?: string | null;
}

/**
 * Read the identity row through the canonical Postgres connection.
 *
 * Authentication and tenancy must not depend on the optional PostgREST data
 * plane: a PostgREST outage previously degraded a valid user into a claims-only
 * identity and made existing organization memberships appear absent.
 */
export async function loadCanonicalProfile(profileId: string): Promise<CanonicalProfile | null> {
  try {
    const rows = await getPgClient()<CanonicalProfile[]>`
      select id, email, display_name, role, avatar_url, created_at, username, onboarded_at
      from public.profiles
      where id = ${profileId}::uuid
      limit 1
    `;
    return rows[0] ?? null;
  } catch (error) {
    // Keep the previous migration-lag tolerance: enrichment columns may reach
    // application code before every database has them. Only undefined-column
    // gets a core-only retry; connection and authorization failures propagate.
    if ((error as { code?: unknown })?.code !== '42703') throw error;
    const rows = await getPgClient()<
      Array<Pick<CanonicalProfile, 'id' | 'email' | 'display_name' | 'role'>>
    >`
      select id, email, display_name, role
      from public.profiles
      where id = ${profileId}::uuid
      limit 1
    `;
    const profile = rows[0];
    return profile
      ? {
          ...profile,
          avatar_url: null,
          created_at: null,
          username: null,
          // Fail OPEN on the migration-lag path: this branch only runs when the
          // column itself is missing, and a null marker would push every user
          // of that database through the first-run setup flow at /onboarding.
          onboarded_at: new Date().toISOString(),
        }
      : null;
  }
}

/**
 * The profile and its organizations in one statement, for the identity step of every signed-in
 * request. Same rows, order and column-lag tolerance as the two reads around it.
 */
export async function loadCanonicalDirectory(profileId: string): Promise<{
  profile: CanonicalProfile | null;
  memberships: CanonicalOrganizationMembership[];
}> {
  type Row = CanonicalProfile & {
    org_id: string | null;
    org_name: string;
    org_slug: string | null;
    org_kind: string | null;
    org_role: string;
    org_onboarded_at: string | null;
    org_hub_name: string | null;
  };
  let rows: Row[];
  try {
    rows = await getPgClient()<Row[]>`
      select
        p.id, p.email, p.display_name, p.role, p.avatar_url, p.created_at, p.username,
        p.onboarded_at,
        o.id as org_id, o.name as org_name, o.slug as org_slug, o.kind as org_kind,
        m.role as org_role, o.onboarded_at as org_onboarded_at, o.hub_name as org_hub_name
      from public.profiles p
      left join public.organization_members m on m.profile_id = p.id
      left join public.organizations o on o.id = m.organization_id
      where p.id = ${profileId}::uuid
      order by o.name asc, o.id asc
    `;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== '42703') throw error;
    return {
      profile: await loadCanonicalProfile(profileId),
      memberships: await loadCanonicalMemberships(profileId),
    };
  }
  const first = rows[0];
  if (!first) return { profile: null, memberships: [] };
  const { id, email, display_name, role, avatar_url, created_at, username, onboarded_at } = first;
  return {
    profile: { id, email, display_name, role, avatar_url, created_at, username, onboarded_at },
    memberships: rows.flatMap((r) =>
      r.org_id
        ? [
            {
              id: r.org_id,
              name: r.org_name,
              slug: r.org_slug,
              kind: r.org_kind,
              role: r.org_role,
              onboarded_at: r.org_onboarded_at,
              hub_name: r.org_hub_name,
            },
          ]
        : [],
    ),
  };
}

/** All canonical organizations for a profile, ordered for deterministic defaults. */
export async function loadCanonicalMemberships(
  profileId: string,
): Promise<CanonicalOrganizationMembership[]> {
  return getPgClient()<CanonicalOrganizationMembership[]>`
    select
      o.id,
      o.name,
      o.slug,
      o.kind,
      m.role,
      o.onboarded_at
    from public.organization_members m
    inner join public.organizations o on o.id = m.organization_id
    where m.profile_id = ${profileId}::uuid
    order by o.name asc, o.id asc
  `;
}

export async function hasCanonicalMembership(profileId: string, orgId?: string): Promise<boolean> {
  const rows = orgId
    ? await getPgClient()<Array<{ present: number }>>`
        select 1 as present
        from public.organization_members
        where profile_id = ${profileId}::uuid
          and organization_id = ${orgId}::uuid
        limit 1
      `
    : await getPgClient()<Array<{ present: number }>>`
        select 1 as present
        from public.organization_members
        where profile_id = ${profileId}::uuid
        limit 1
      `;
  return rows.length > 0;
}

/** Read the built-in role in exactly this organization, without a membership cache. */
export async function loadCanonicalMembershipRole(
  profileId: string,
  orgId: string,
): Promise<string | null> {
  const rows = await getPgClient()<Array<{ role: string }>>`
    select role from public.organization_members
    where profile_id = ${profileId}::uuid and organization_id = ${orgId}::uuid
    limit 1
  `;
  return rows[0]?.role ?? null;
}

export function canAuditOrganizationChats(role: string | null): boolean {
  return role === 'owner' || role === 'admin';
}
