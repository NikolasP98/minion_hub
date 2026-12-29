/**
 * Tenancy & identity — organizations, GoTrue users, memberships, roles,
 * app_modules, personal_agents, join links/requests. Everything downstream
 * (crm/catalog/pos/…) references the org ids exported here.
 *
 * Recon disagreement (see task brief "verify against code; code wins"):
 * `personal_agents` is declared as a Postgres table in
 * `@minion-stack/db/pg/schema/personal-agents.ts` and imported from
 * `@minion-stack/db/pg` by `src/server/services/personal-agent.service.ts` —
 * it is NOT a libsql/gateway table. Seeded here, not in gateway-libsql.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { matrixUuid, matrixTextId, personaEmail, QA_PASSWORD } from './ids';
import type { SeedContext } from './db';
import {
  PLUGINS_OFF_ORG,
  PLUGINS_OFF_ORG_MATRIX_ID,
  PLUGIN_PROOF_PERSONAS,
} from './plugin-off-ids';

export const ORG_BUSINESS = matrixUuid('tenancy.org.business');
export const ORG_PERSONAL = matrixUuid('tenancy.org.personal');
export const ORG_MODULES_OFF = matrixUuid('tenancy.org.business.modules-off');
export const ORG_ROLE_TEMPLATES = matrixUuid('tenancy.org.organization-roles');
export const ORG_IDENTITY_REQUIRED = matrixUuid('tenancy.org.business.identity-required');

/** GoTrue id for a user matrix id — every other module that needs "the owner"
 *  or "a contact's linked profile" calls this instead of re-deriving it. */
export function userId(matrixId: string): string {
  return matrixUuid(matrixId);
}

export async function ensureSeededPersonalAgent(
  ctx: Pick<SeedContext, 'sql'>,
  params: {
    profileId: string;
    agentId: string;
    displayName: string;
    provisioningStatus?: UserSpec['provisioningStatus'];
  },
): Promise<void> {
  const status = params.provisioningStatus ?? 'active';
  await ctx.sql.begin(async (tx) => {
    const [profile] = await tx<{ personal_agent_id: string | null }[]>`
      select personal_agent_id from profiles where id = ${params.profileId} for update
    `;
    if (!profile) throw new Error(`QA profile ${params.profileId} does not exist`);
    const [existing] = await tx<
      {
        agent_id: string;
        display_name: string;
        provisioning_status: string;
        provisioning_error: string | null;
        retry_count: number;
        last_retry_at: Date | null;
      }[]
    >`
      select agent_id, display_name, provisioning_status,
             provisioning_error, retry_count, last_retry_at
      from personal_agents
      where profile_id = ${params.profileId}
      for update
    `;

    const hasAgentRow = Boolean(existing);
    const hasAgentId = Boolean(existing?.agent_id.trim());
    const validAgent =
      hasAgentId &&
      existing!.provisioning_status === status &&
      existing!.display_name.trim().length > 0;
    if (validAgent) {
      if (profile.personal_agent_id !== existing!.agent_id) {
        await tx`
          update profiles set personal_agent_id = ${existing!.agent_id} where id = ${params.profileId}
        `;
      }
      return;
    }

    const actualAgentId = hasAgentId ? existing!.agent_id : params.agentId;
    if (hasAgentRow) {
      await tx`
        update personal_agents set
          agent_id = case
            when nullif(btrim(agent_id), '') is null then ${params.agentId}
            else agent_id
          end,
          display_name = case
            when btrim(display_name) = '' then ${params.displayName}
            else display_name
          end,
          provisioning_status = ${status},
          provisioning_error = null,
          retry_count = 0,
          last_retry_at = null,
          updated_at = now()
        where profile_id = ${params.profileId}
      `;
    } else {
      await tx`
        insert into personal_agents (id, profile_id, agent_id, display_name, provisioning_status)
        values (${params.agentId}, ${params.profileId}, ${params.agentId}, ${params.displayName}, ${status})
      `;
    }
    await tx`
      update profiles set personal_agent_id = ${actualAgentId} where id = ${params.profileId}
    `;
  });
}

/** Find-or-create a GoTrue user by email, idempotently. Shared with
 *  ui-audit-compat.ts so the four ui-audit-* personas provision the same way. */
export async function findOrCreateGoTrueUser(
  admin: SupabaseClient,
  id: string,
  email: string,
  password: string,
  metadata: Record<string, unknown> = {},
): Promise<string> {
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const found = data.users.find((u) => u.email === email);
    if (found) {
      const { error: updateError } = await admin.auth.admin.updateUserById(found.id, {
        password,
        email_confirm: true,
        user_metadata: metadata,
      });
      if (updateError) throw updateError;
      return found.id;
    }
    if (data.users.length < 200) break;
  }
  // GoTrue assigns its own id unless the deployment supports a caller-supplied
  // one; we ask for `id` (deterministic) but fall back to whatever comes back
  // so a stack that ignores it still works — callers key off the RETURN value.
  const created = await admin.auth.admin.createUser({
    id,
    email,
    password,
    email_confirm: true,
    user_metadata: metadata,
  });
  if (created.error || !created.data.user) {
    // Retry without the explicit id — some GoTrue versions reject a client-chosen uuid.
    const retry = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: metadata,
    });
    if (retry.error || !retry.data.user)
      throw retry.error ?? new Error(`createUser failed for ${email}`);
    return retry.data.user.id;
  }
  return created.data.user.id;
}

interface UserSpec {
  id: string;
  systemRole: string | null; // member_roles.role_key ('custom-reception' for the custom-role persona)
  sourceRoleKey?: string; // createCustomRole-style: what the custom role was cloned from
  legacyRole: 'owner' | 'admin' | 'member';
  orgs: string[]; // organization ids this user belongs to
  platformAdmin?: boolean;
  accountType?: 'person' | 'service';
  provisioningStatus?: 'pending' | 'provisioning' | 'active' | 'error';
  skipMemberRoles?: boolean; // the legacy-member fallback path
}

const USERS: UserSpec[] = [
  {
    id: PLUGIN_PROOF_PERSONAS.bAdmin,
    systemRole: 'admin',
    legacyRole: 'admin',
    orgs: [PLUGINS_OFF_ORG],
  },
  {
    id: PLUGIN_PROOF_PERSONAS.bMember,
    systemRole: 'manager',
    legacyRole: 'member',
    orgs: [PLUGINS_OFF_ORG],
  },
  {
    id: PLUGIN_PROOF_PERSONAS.bStaff,
    systemRole: 'staff',
    legacyRole: 'member',
    orgs: [PLUGINS_OFF_ORG],
  },
  {
    id: PLUGIN_PROOF_PERSONAS.both,
    systemRole: 'manager',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS, PLUGINS_OFF_ORG],
  },
  {
    id: 'tenancy.user.access-manager',
    systemRole: 'custom-qa-access',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS],
  },
  { id: 'tenancy.user.owner', systemRole: 'owner', legacyRole: 'owner', orgs: [ORG_BUSINESS] },
  { id: 'tenancy.user.admin', systemRole: 'admin', legacyRole: 'admin', orgs: [ORG_BUSINESS] },
  { id: 'tenancy.user.manager', systemRole: 'manager', legacyRole: 'member', orgs: [ORG_BUSINESS] },
  { id: 'tenancy.user.staff', systemRole: 'staff', legacyRole: 'member', orgs: [ORG_BUSINESS] },
  { id: 'tenancy.user.viewer', systemRole: 'viewer', legacyRole: 'member', orgs: [ORG_BUSINESS] },
  {
    id: 'tenancy.user.custom-role',
    systemRole: 'custom-reception',
    sourceRoleKey: 'staff',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS],
  },
  {
    id: 'tenancy.user.legacy-member',
    systemRole: null,
    legacyRole: 'member',
    orgs: [ORG_BUSINESS],
    skipMemberRoles: true,
  },
  {
    id: 'tenancy.user.platform-admin',
    systemRole: 'staff',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS],
    platformAdmin: true,
  },
  {
    id: 'tenancy.user.service-account',
    systemRole: 'staff',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS],
    accountType: 'service',
  },
  {
    id: 'tenancy.user.pending-agent',
    systemRole: 'staff',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS],
    provisioningStatus: 'pending',
  },
  { id: 'tenancy.user.no-org', systemRole: null, legacyRole: 'member', orgs: [] },
  {
    id: 'tenancy.user.two-orgs',
    systemRole: 'staff',
    legacyRole: 'member',
    orgs: [ORG_BUSINESS, ORG_PERSONAL],
  },
];

export const SIMULATION_OWNER_TWO_ORGS = 'tenancy.user.simulation-owner-two-orgs';

/** Narrow additive seed for browser/native org-switch proof; touches only this persona. */
export async function seedSimulationOwnerTwoOrgs(
  ctx: Pick<SeedContext, 'sql' | 'admin' | 'register' | 'now'>,
): Promise<void> {
  const { sql, admin, register, now } = ctx;
  const email = personaEmail(SIMULATION_OWNER_TWO_ORGS);
  const profileId = await findOrCreateGoTrueUser(
    admin,
    userId(SIMULATION_OWNER_TWO_ORGS),
    email,
    QA_PASSWORD,
    {
      full_name: SIMULATION_OWNER_TWO_ORGS,
    },
  );
  await sql.begin(async (tx) => {
    await tx`insert into profiles(id,email,display_name,role,account_type,onboarded_at)
      values(${profileId},${email},${SIMULATION_OWNER_TWO_ORGS},'user','person',${now})
      on conflict(id) do update set email=excluded.email,display_name=excluded.display_name,
        role=excluded.role,account_type=excluded.account_type,onboarded_at=excluded.onboarded_at`;
    for (const orgId of [ORG_BUSINESS, ORG_PERSONAL]) {
      await tx`insert into organization_members(organization_id,profile_id,role)
        values(${orgId},${profileId},'owner')
        on conflict(organization_id,profile_id) do update set role=excluded.role`;
      await tx`insert into member_roles(org_id,profile_id,role_key) values(${orgId},${profileId},'owner')
        on conflict(org_id,profile_id,role_key) do nothing`;
    }
  });
  await ensureSeededPersonalAgent(ctx, {
    profileId,
    agentId: matrixTextId(SIMULATION_OWNER_TWO_ORGS, 'personal-agent'),
    displayName: `${SIMULATION_OWNER_TWO_ORGS} agent`,
  });
  register(SIMULATION_OWNER_TWO_ORGS, { table: 'profiles', where: { id: profileId } });
}

export async function seed(ctx: SeedContext): Promise<void> {
  const { sql, admin, register, now } = ctx;
  // The schema snapshot intentionally has no data. Canonical system catalog is
  // required by both normal role management and simulation rank admission.
  for (const [key, name, rank] of [
    ['owner', 'Owner', 100],
    ['admin', 'Admin', 80],
    ['manager', 'Manager', 60],
    ['staff', 'Staff', 40],
    ['viewer', 'Viewer', 20],
  ] as const) {
    await sql`insert into permission_roles(key,name,rank,is_system) values(${key},${name},${rank},true) on conflict(key) do nothing`;
    register(`tenancy.system-role.${key}`, { table: 'permission_roles', where: { key } });
  }

  // `onboarded_at` stamps every seeded org and persona (below) as already set
  // up, so no QA login lands on the first-run /onboarding flows.
  // TODO(handoff): there is no DELIBERATE fixture for a not-yet-onboarded org
  // or user, so the QA stack cannot exercise either first-run flow end to end.
  // Adding one needs a USERS spec entry + a MATRIX id + a registration (and a
  // fourth org with an owner for the org flow) while keeping
  // seed.contract.test.ts's "every ordinary persona has an ACTIVE personal
  // agent" assertion true. See meta proposals/2026-10-12-hub-onboarding-org-user.md.
  await sql`
    insert into organizations (id, name, slug, kind, onboarded_at)
    values
      (${ORG_BUSINESS}, 'QA Business Org', 'qa-business', 'business', ${now}),
      (${ORG_PERSONAL}, 'QA Personal Org', 'qa-personal', 'personal', ${now}),
      (${ORG_MODULES_OFF}, 'QA Modules-Off Org', 'qa-modules-off', 'business', ${now}),
      (${ORG_IDENTITY_REQUIRED}, 'QA Identity-Required Org', 'qa-identity-required', 'business', ${now})
    on conflict (id) do update set name = excluded.name, slug = excluded.slug, kind = excluded.kind,
      onboarded_at = excluded.onboarded_at
  `;
  // Do not seed apps through JS. The contract checks what the migration/trigger wrote.
  for (const [kind, orgId] of [
    ['business', ORG_BUSINESS],
    ['personal', ORG_PERSONAL],
  ] as const) {
    for (const app of ['clinic', 'extras']) {
      register(`tenancy.org-app.${kind}.${app}`, {
        table: 'org_apps',
        where: { org_id: orgId, app },
      });
    }
  }
  for (const [id, matrixId] of [
    [ORG_BUSINESS, 'tenancy.org.business'],
    [ORG_PERSONAL, 'tenancy.org.personal'],
    [ORG_MODULES_OFF, 'tenancy.org.business.modules-off'],
    [ORG_IDENTITY_REQUIRED, 'tenancy.org.business.identity-required'],
  ] as const) {
    register(matrixId, { table: 'organizations', where: { id } });
  }

  await sql`
    insert into app_modules (org_id, module_id, enabled)
    values
      (${ORG_MODULES_OFF}, 'pos', false),
      (${ORG_MODULES_OFF}, 'stock', false)
    on conflict (org_id, module_id) do update set enabled = excluded.enabled
  `;

  await sql`
    insert into pos_settings (org_id, requirements)
    values (${ORG_IDENTITY_REQUIRED}, ${sql.json({ identityDocument: 'required' })})
    on conflict (org_id) do update set requirements = excluded.requirements
  `;

  await sql`
    insert into organizations (id, name, slug, kind, onboarded_at)
    values (${PLUGINS_OFF_ORG}, 'QA Plugin Proof Business', 'qa-plugins-off', 'business', ${now})
    on conflict (id) do update set name = excluded.name, kind = excluded.kind
  `;
  register(PLUGINS_OFF_ORG_MATRIX_ID, { table: 'organizations', where: { id: PLUGINS_OFF_ORG } });

  await seedOrganizationRoleFixtures(ctx);

  for (const spec of USERS) {
    const id = userId(spec.id);
    const email = personaEmail(spec.id);
    const gotrueId = await findOrCreateGoTrueUser(admin, id, email, QA_PASSWORD, {
      full_name: spec.id,
    });

    await sql`
      insert into profiles (id, email, display_name, role, account_type, onboarded_at)
      values (
        ${gotrueId}, ${email}, ${spec.id}, ${spec.platformAdmin ? 'admin' : 'user'},
        ${spec.accountType ?? 'person'}, ${now}
      )
      on conflict (id) do update set
        email = excluded.email, display_name = excluded.display_name,
        role = excluded.role, account_type = excluded.account_type,
        onboarded_at = excluded.onboarded_at
    `;
    // 'tenancy.user.pending-agent' and 'tenancy.user.legacy-member' are
    // registered below against the table their matrix entry actually
    // promises (personal_agents / organization_members) — registering them
    // here too would just be overwritten (a duplicate registration).
    if (spec.id !== 'tenancy.user.pending-agent' && spec.id !== 'tenancy.user.legacy-member') {
      register(spec.id, { table: 'profiles', where: { id: gotrueId } });
    }

    for (const orgId of spec.orgs) {
      await sql`
        insert into organization_members (organization_id, profile_id, role)
        values (${orgId}, ${gotrueId}, ${spec.legacyRole})
        on conflict (organization_id, profile_id) do update set role = excluded.role
      `;
      if (!spec.skipMemberRoles && spec.systemRole) {
        await sql`
          insert into member_roles (org_id, profile_id, role_key)
          values (${orgId}, ${gotrueId}, ${spec.systemRole})
          on conflict (org_id, profile_id, role_key) do nothing
        `;
      }
    }

    const primaryOrg = spec.orgs[0];
    if (spec.systemRole === 'custom-reception' && primaryOrg) {
      await sql`
        insert into org_roles (org_id, key, name, rank, source_role_key, created_by)
        values (${primaryOrg}, 'custom-reception', 'Reception (QA)', 40, ${spec.sourceRoleKey ?? 'staff'}, ${gotrueId})
        on conflict (org_id, key) do update set name = excluded.name
      `;
      await sql`
        insert into permission_rules (org_id, role_key, module, can_view, can_create, can_edit, can_delete, can_export, can_manage, if_owner)
        values (${primaryOrg}, 'custom-reception', 'pos', true, true, true, false, false, false, true)
        on conflict (org_id, role_key, module) do update set if_owner = excluded.if_owner
      `;
    }

    if (primaryOrg) {
      const agentId = matrixTextId(spec.id, 'personal-agent');
      await ensureSeededPersonalAgent(ctx, {
        profileId: gotrueId,
        agentId,
        displayName: `${spec.id} agent`,
        provisioningStatus: spec.provisioningStatus ?? 'active',
      });
    }
  }
  await seedSimulationOwnerTwoOrgs(ctx);

  register('tenancy.user.pending-agent', {
    table: 'personal_agents',
    where: { profile_id: userId('tenancy.user.pending-agent'), provisioning_status: 'pending' },
  });
  register('tenancy.user.legacy-member', {
    table: 'organization_members',
    where: { organization_id: ORG_BUSINESS, profile_id: userId('tenancy.user.legacy-member') },
  });

  // join_request / join_link — three fixed rows, org.business.
  const pendingRequestId = matrixUuid('tenancy.join.request-pending');
  await sql`
    insert into join_request (id, supabase_id, user_id, email, display_name, status, organization_id, requested_role)
    values (
      ${pendingRequestId}, ${userId('tenancy.user.no-org')}, ${userId('tenancy.user.no-org')},
      ${personaEmail('tenancy.user.no-org')}, 'QA No-Org Requester', 'pending', ${ORG_BUSINESS}, 'user'
    )
    on conflict (id) do update set status = excluded.status
  `;
  register('tenancy.join.request-pending', {
    table: 'join_request',
    where: { id: pendingRequestId },
  });

  const expiredToken = 'qa-join-link-expired';
  const revokedToken = 'qa-join-link-revoked';
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  await sql`
    insert into join_link (id, token, organization_id, role, created_by, expires_at, revoked)
    values
      (${matrixUuid('tenancy.join.link-expired')}, ${expiredToken}, ${ORG_BUSINESS}, 'user', ${userId('tenancy.user.owner')}, ${yesterday}, false),
      (${matrixUuid('tenancy.join.link-revoked')}, ${revokedToken}, ${ORG_BUSINESS}, 'user', ${userId('tenancy.user.owner')}, null, true)
    on conflict (token) do update set expires_at = excluded.expires_at, revoked = excluded.revoked
  `;
  register('tenancy.join.link-expired', { table: 'join_link', where: { token: expiredToken } });
  register('tenancy.join.link-revoked', { table: 'join_link', where: { token: revokedToken } });

  // Sandbox POC (spec 010): the /sandbox grid is empty until an admin asks the
  // assistant to build something, so one trivial element proves the table,
  // the RLS policy and the iframe host all work before any agent turn.
  const sandboxElementId = matrixUuid('tenancy.sandbox.hello');
  await sql`
    insert into sandbox_elements (id, org_id, page, title, html, css, js, w, h, position, created_by)
    values (
      ${sandboxElementId}, ${ORG_BUSINESS}, 'default', 'Hello sandbox',
      ${'<h1>Hello sandbox</h1><p>Ask the assistant for a chart.</p>'},
      ${'h1{font:600 18px/1.3 system-ui;margin:0 0 4px}p{font:14px/1.4 system-ui;margin:0;opacity:.7}'},
      ${''}, 2, 1, 0, ${userId('tenancy.user.owner')}
    )
    on conflict (id) do update set title = excluded.title, html = excluded.html,
      css = excluded.css, js = excluded.js, w = excluded.w, h = excluded.h,
      position = excluded.position, updated_at = now()
  `;
  register('tenancy.sandbox.hello', {
    table: 'sandbox_elements',
    where: { id: sandboxElementId },
  });

  // Sandbox block kit (spec 049): one JSON-described block next to the custom
  // element, so the native renderer, the `spec` column and the seed pairing
  // are all exercised by the QA stack.
  const sandboxBlockId = matrixUuid('tenancy.sandbox.kpi');
  const sandboxBlockSpec = {
    v: 1,
    type: 'kpi',
    source: {
      dataset: 'pos.tickets',
      metric: { fn: 'count', col: '*' },
      period: { col: 'submitted_at', range: 'last_30d' },
    },
    format: 'number',
    compare: true,
  };
  await sql`
    insert into sandbox_elements (id, org_id, page, title, spec, w, h, position, created_by)
    values (
      ${sandboxBlockId}, ${ORG_BUSINESS}, 'default', 'Tickets (30 days)',
      ${sql.json(sandboxBlockSpec)}, 1, 1, 1, ${userId('tenancy.user.owner')}
    )
    on conflict (id) do update set title = excluded.title, spec = excluded.spec,
      w = excluded.w, h = excluded.h, position = excluded.position, updated_at = now()
  `;
  register('tenancy.sandbox.kpi', {
    table: 'sandbox_elements',
    where: { id: sandboxBlockId },
  });

  // Custom nav (spec 037): a "Staff" section with a Sell link and the moved
  // Appointments main. Fixed ids keep the seed deterministic.
  const navConfig = {
    version: 1,
    builtin: {},
    sections: [
      {
        id: 'st4ff1',
        slug: 'staff',
        label: 'Staff',
        icon: '🧑‍⚕️',
        pages: [
          { id: 'k3x9q2', kind: 'link', slug: 'sell', label: 'Sell', target: '/pos/sell' },
          {
            id: 'a1b2c3',
            kind: 'main',
            slug: 'appointments',
            label: 'Appointments',
            target: '/pos/appointments',
          },
        ],
      },
    ],
    builtinSections: {},
  };
  await sql`
    insert into app_nav_config (org_id, value)
    values (${ORG_BUSINESS}, ${sql.json(navConfig)})
    on conflict (org_id) do update set value = excluded.value, updated_at = now()
  `;
  register('tenancy.nav.staff-section', {
    table: 'app_nav_config',
    where: { org_id: ORG_BUSINESS },
  });
  // Explicit can_view=false on the Sell link so the viewer persona proves the
  // 404 path through the override, not just the inherited /pos/sell rule.
  await sql`
    insert into permission_rules
      (org_id, role_key, module, can_view, can_create, can_edit, can_delete, can_export, can_manage)
    values (${ORG_BUSINESS}, 'viewer', 'page:k3x9q2', false, false, false, false, false, false)
    on conflict (org_id, role_key, module) do update set can_view = false
  `;
  register('tenancy.nav.staff-sell-viewer-rule', {
    table: 'permission_rules',
    where: { org_id: ORG_BUSINESS, role_key: 'viewer', module: 'page:k3x9q2' },
  });
  // Simulation sessions come from real GoTrue login; seeds never fabricate session claims.
  for (const [key, name] of [
    ['custom-qa-access', 'Access manager (QA)'],
    ['custom-qa-empty', 'No pages (QA)'],
  ]) {
    await sql`insert into org_roles(org_id,key,name,rank,source_role_key,created_by)
      values(${ORG_BUSINESS},${key},${name},40,'viewer',${userId('tenancy.user.owner')})
      on conflict(org_id,key) do update set name=excluded.name,rank=excluded.rank`;
  }
  const fixtures = [
    {
      role: 'custom-qa-access',
      module: 'roles',
      view: true,
      edit: true,
      manage: false,
      own: false,
      level: 0,
    },
    {
      role: 'custom-qa-access',
      module: 'users',
      view: true,
      edit: false,
      manage: true,
      own: false,
      level: 0,
    },
    {
      role: 'custom-qa-access',
      module: 'crm',
      view: true,
      edit: true,
      manage: false,
      own: true,
      level: 0,
    },
    {
      role: 'custom-qa-empty',
      module: 'overview',
      view: false,
      edit: false,
      manage: false,
      own: false,
      level: 0,
    },
    {
      role: 'custom-qa-empty',
      module: 'page:/home',
      view: false,
      edit: false,
      manage: false,
      own: false,
      level: 0,
    },
    {
      role: 'custom-qa-empty',
      module: 'page:/overview',
      view: false,
      edit: false,
      manage: false,
      own: false,
      level: 0,
    },
  ];
  for (const row of fixtures) {
    await sql`insert into permission_rules(org_id,role_key,module,can_view,can_create,can_edit,can_delete,can_export,can_manage,if_owner,field_level)
      values(${ORG_BUSINESS},${row.role},${row.module},${row.view},false,${row.edit},false,false,${row.manage},${row.own},${row.level})
      on conflict(org_id,role_key,module) do update set can_view=excluded.can_view,can_edit=excluded.can_edit,
      can_manage=excluded.can_manage,if_owner=excluded.if_owner,field_level=excluded.field_level`;
  }
  register('tenancy.simulation.access-role', {
    table: 'org_roles',
    where: { org_id: ORG_BUSINESS, key: 'custom-qa-access' },
  });
  register('tenancy.simulation.empty-role', {
    table: 'org_roles',
    where: { org_id: ORG_BUSINESS, key: 'custom-qa-empty' },
  });
  await seedBrandingFixtures(ctx);
  register('tenancy.simulation.crm-limits', {
    table: 'permission_rules',
    where: {
      org_id: ORG_BUSINESS,
      role_key: 'custom-qa-access',
      module: 'crm',
      if_owner: true,
      field_level: 0,
    },
  });
}

/** Additive, independently callable fixture: does not reset unrelated QA organizations. */
export async function seedOrganizationRoleFixtures(
  ctx: Pick<SeedContext, 'sql' | 'admin' | 'register' | 'now'>,
): Promise<void> {
  const { sql, admin, register, now } = ctx;
  await sql`insert into organizations(id,name,slug,kind,onboarded_at,role_model,default_role_key)
    values(${ORG_ROLE_TEMPLATES},'QA Organization Roles','qa-organization-roles','business',${now},'organization','custom-administrator')
    on conflict(id) do update set role_model='organization',default_role_key='custom-administrator',onboarded_at=excluded.onboarded_at`;
  await sql`insert into org_roles(org_id,key,name,rank,source_role_key,template_id,template_version)
    values(${ORG_ROLE_TEMPLATES},'custom-administrator','Administrator',80,'admin','admin',1)
    on conflict(org_id,key) do update set name=excluded.name,rank=excluded.rank`;
  // Match the version-1 Administrator snapshot. The seed contract independently
  // compares these fixture grants with the current resolver module vocabulary.
  for (const module of [
    'overview',
    'crm',
    'finance',
    'sales',
    'scheduling',
    'support',
    'projects',
    'memberships',
    'comms',
    'brains',
    'stock',
    'ads',
    'pos',
    'pulse',
    'agents',
    'channels',
    'flows',
    'marketplace',
    'reliability',
    'workspace',
    'settings',
    'users',
    'roles',
    'tools',
  ]) {
    const write = module !== 'overview';
    const field = ['crm', 'finance', 'scheduling'].includes(module) ? 1 : 0;
    await sql`insert into permission_rules(org_id,role_key,module,can_view,can_create,can_edit,can_delete,can_export,can_manage,if_owner,field_level)
      values(${ORG_ROLE_TEMPLATES},'custom-administrator',${module},true,${write},${write},${write},${write},${write},false,${field})
      on conflict(org_id,role_key,module) do update set can_view=true,can_create=excluded.can_create,can_edit=excluded.can_edit,
      can_delete=excluded.can_delete,can_export=excluded.can_export,can_manage=excluded.can_manage,if_owner=false,field_level=excluded.field_level`;
  }
  register('tenancy.org.organization-roles', {
    table: 'organizations',
    where: { id: ORG_ROLE_TEMPLATES, role_model: 'organization' },
  });
  register('tenancy.role.organization-administrator', {
    table: 'org_roles',
    where: { org_id: ORG_ROLE_TEMPLATES, key: 'custom-administrator' },
  });

  for (const [suffix, ownership, assigned] of [
    ['owner', 'owner', true],
    ['member', 'member', true],
    ['missing-role', 'member', false],
  ] as const) {
    const matrixId = `tenancy.user.organization-${suffix}`;
    const email = personaEmail(matrixId);
    const id = await findOrCreateGoTrueUser(admin, userId(matrixId), email, QA_PASSWORD, {
      full_name: matrixId,
    });
    await sql`insert into profiles(id,email,display_name,role,account_type,onboarded_at)
      values(${id}::uuid,${email},${matrixId},'user','person',${now})
      on conflict(id) do update set email=excluded.email,display_name=excluded.display_name,role='user',onboarded_at=excluded.onboarded_at`;
    await sql`insert into organization_members(organization_id,profile_id,role) values(${ORG_ROLE_TEMPLATES}::uuid,${id}::uuid,${ownership})
      on conflict(organization_id,profile_id) do update set role=excluded.role`;
    if (assigned)
      await sql`insert into member_roles(org_id,profile_id,role_key)
      values(${ORG_ROLE_TEMPLATES}::uuid,${id}::uuid,'custom-administrator') on conflict do nothing`;
    register(matrixId, { table: 'profiles', where: { id } });
    await ensureSeededPersonalAgent(ctx, {
      profileId: id,
      agentId: matrixTextId(matrixId, 'personal-agent'),
      displayName: `${matrixId} agent`,
    });
  }
}

/** Additive branding fixtures; safe to run independently after existing tenancy seeds. */
export async function seedBrandingFixtures(
  ctx: Pick<SeedContext, 'sql' | 'admin' | 'register' | 'now'>,
) {
  const personas = [
    ['tenancy.user.branding-owner', 'owner', 'owner'],
    ['tenancy.user.branding-staff', 'member', 'staff'],
    ['tenancy.user.branding-admin', 'member', 'staff'],
  ] as const;
  const profiles = new Map<string, string>();
  for (const [persona] of personas) {
    const profile = await findOrCreateGoTrueUser(
      ctx.admin,
      userId(persona),
      personaEmail(persona),
      QA_PASSWORD,
      { full_name: persona },
    );
    profiles.set(persona, profile);
    await ctx.sql`insert into profiles(id,email,display_name,role,onboarded_at)
      values(${profile},${personaEmail(persona)},${persona},${persona.endsWith('-admin') ? 'admin' : 'user'},${ctx.now})
      on conflict(id) do update set role=excluded.role,onboarded_at=excluded.onboarded_at`;
    ctx.register(persona, { table: 'profiles', where: { id: profile } });
    await ensureSeededPersonalAgent(ctx, {
      profileId: profile,
      agentId: matrixTextId(persona, 'personal-agent'),
      displayName: `${persona} agent`,
    });
  }
  const fixtures = [
    ['short', 'Faces', null],
    ['long', 'An Organization Name Longer Than Fifteen', null],
    ['custom', 'Shared Legal Organization', 'Clínica Faces'],
    ['minion', 'An Explicit Default Organization', 'MINION'],
    ['maximum', 'Maximum Width Name', 'WWWWWWWWWWWWWWW'],
  ] as const;
  for (const [key, name, hubName] of fixtures) {
    const matrixId = `tenancy.branding.${key}`;
    const id = matrixUuid(matrixId);
    await ctx.sql`insert into organizations(id,name,slug,kind,onboarded_at,hub_name)
      values(${id},${name},${`qa-branding-${key}`},'business',${ctx.now},${hubName})
      on conflict(id) do update set name=excluded.name,hub_name=excluded.hub_name`;
    ctx.register(matrixId, { table: 'organizations', where: { id, name } });
    for (const [persona, role, roleKey] of personas) {
      const profile = profiles.get(persona);
      if (!profile) throw new Error('Branding fixture profile was not provisioned');
      await ctx.sql`insert into organization_members(organization_id,profile_id,role)
        values(${id},${profile},${role}) on conflict(organization_id,profile_id) do nothing`;
      await ctx.sql`insert into member_roles(org_id,profile_id,role_key)
        values(${id},${profile},${roleKey}) on conflict(org_id,profile_id,role_key) do nothing`;
    }
  }
}
