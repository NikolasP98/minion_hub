type LegacyStaff = { sourceKey: string; enabled: boolean };
type VerifiedRosterRow = {
  sourceKey: string;
  email: string;
  emailVerified: boolean;
  roleKey: string;
};
type ExistingIdentity = {
  email: string;
  profileId: string;
  emailConfirmed: boolean;
  organizationMember: boolean;
};

export type StaffDisposition =
  | 'protected'
  | 'disabled'
  | 'needsVerifiedRoster'
  | 'identityConflict'
  | 'preserveMembership'
  | 'roleNotApproved'
  | 'approveVerifiedJoinRequest'
  | 'secureAccountSetup';

export function planStaffEnrollment(input: {
  source: readonly LegacyStaff[];
  roster: readonly VerifiedRosterRow[];
  identities: readonly ExistingIdentity[];
  protectedSourceKey: string;
  protectedProfileId: string;
  approvedRoleKeys: ReadonlySet<string>;
}): Array<{ sourceKey: string; disposition: StaffDisposition }> {
  const emailKey = (email: string) => email.trim().toLowerCase();
  const normalizedRoster = input.roster.map((row) => ({ ...row, email: emailKey(row.email) }));
  const decide = ({ sourceKey, enabled }: LegacyStaff): StaffDisposition => {
    if (sourceKey === input.protectedSourceKey) return 'protected';
    if (!enabled) return 'disabled';
    const rows = normalizedRoster.filter((row) => row.sourceKey === sourceKey);
    if (rows.length > 1) return 'identityConflict';
    const [roster] = rows;
    if (!roster?.emailVerified || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(roster.email))
      return 'needsVerifiedRoster';
    const emailDuplicates = normalizedRoster.filter((row) => row.email === roster.email);
    const identities = input.identities.filter(
      (identity) => emailKey(identity.email) === roster.email,
    );
    if (identities.some((identity) => identity.profileId === input.protectedProfileId))
      return 'protected';
    if (
      emailDuplicates.length !== 1 ||
      identities.length > 1 ||
      identities.some((identity) => !identity.emailConfirmed)
    ) {
      return 'identityConflict';
    }
    const [identity] = identities;
    if (identity?.organizationMember) return 'preserveMembership';
    // Never turn a source administrator label into a Hub ownership or platform grant.
    if (
      ['owner', 'admin', 'platform-admin'].includes(roster.roleKey) ||
      !input.approvedRoleKeys.has(roster.roleKey)
    ) {
      return 'roleNotApproved';
    }
    return identity ? 'approveVerifiedJoinRequest' : 'secureAccountSetup';
  };
  return input.source.map((member) => ({
    sourceKey: member.sourceKey,
    disposition: decide(member),
  }));
}
import { readFileSync, statSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { cutoverDatabase } from './bp-cutover-archive';
import { ORG } from './bp-import';

// Input is a verified roster supplied through a private file. Reading it does
// not invite anyone. Use the normal verified account setup / org join approval
// for the resulting cases, never a generic bearer invitation for an identity match.
// TODO(handoff): Reconcile actual verified recipients and read back their
// admission and assigned clinic capability once the roster arrives (Hub #1625).
if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new Error('unexpected arguments');
    const rosterPath = process.env.BP_IMPORT_ROSTER_FILE ?? '';
    const cutoff = z.iso.datetime({ offset: true }).parse(process.env.BP_IMPORT_SOURCE_CUTOFF);
    const stat = statSync(rosterPath);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 64_000)
      throw new Error('roster must be private');
    const manifest = z
      .object({
        protectedSourceKey: z.string().min(1),
        protectedProfileId: z.uuid(),
        approvedRoleKeys: z.array(z.string().min(1)),
        roster: z.array(
          z.object({
            sourceKey: z.string().min(1),
            email: z.email(),
            emailVerified: z.boolean(),
            roleKey: z.string().min(1),
          }),
        ),
      })
      .strict()
      .parse(JSON.parse(readFileSync(rosterPath, 'utf8')));
    const { url } = cutoverDatabase();
    const db = postgres(url.href, {
      prepare: false,
      max: 1,
      connect_timeout: 10,
      onnotice: () => {},
    });
    try {
      const counts = await db.begin('isolation level repeatable read read only', async (tx) => {
        await tx`set local statement_timeout='15s'`;
        const [owner] =
          await tx`select 1 from public.organization_members where organization_id=${ORG}
          and profile_id=${manifest.protectedProfileId} and role='owner'`;
        if (!owner) throw new Error('excluded owner verification failed');
        const source = await tx<LegacyStaff[]>`select u.source_key "sourceKey",
          (a.payload->>'habilitado'='true' and u.payload->>'estado'='ACTIVO') enabled
          from clinic_cutover.snapshots s join clinic_cutover.records u on u.org_id=s.org_id and u.snapshot_id=s.id
          join clinic_cutover.records a on a.org_id=u.org_id and a.snapshot_id=u.snapshot_id and a.source_key=u.source_key
          where s.org_id=${ORG} and s.source_cutoff=${cutoff}::timestamptz and u.source_table='public.usuario'
            and a.source_table='public.cuenta_acceso'`;
        if (!source.some((user) => user.sourceKey === manifest.protectedSourceKey))
          throw new Error('excluded source alias is unverified');
        const emails = manifest.roster
          .filter((row) => row.emailVerified)
          .map((row) => row.email.trim().toLowerCase());
        const identities = await tx<ExistingIdentity[]>`select a.id "profileId",a.email,
          (a.email_confirmed_at is not null) "emailConfirmed",(m.profile_id is not null) "organizationMember"
          from auth.users a left join public.organization_members m on m.organization_id=${ORG} and m.profile_id=a.id
          where lower(a.email)=any(${tx.array(emails)}::text[])`;
        const approvedRoles = await tx<{ key: string }[]>`select role.key
          from public.org_roles role join public.organizations org on role.org_id=org.id::text
          where org.id=${ORG} and org.role_model='organization' and role.key like 'custom-%'
            and role.key=any(${tx.array(manifest.approvedRoleKeys)}::text[])
          union all
          select role.key from public.permission_roles role cross join public.organizations org
          where org.id=${ORG} and org.role_model='legacy' and role.key in ('manager','staff','viewer')
            and role.key=any(${tx.array(manifest.approvedRoleKeys)}::text[])`;
        const plan = planStaffEnrollment({
          ...manifest,
          source,
          identities,
          approvedRoleKeys: new Set(approvedRoles.map((role) => role.key)),
        });
        const totals: Partial<Record<StaffDisposition, number>> = {};
        for (const member of plan)
          totals[member.disposition] = (totals[member.disposition] ?? 0) + 1;
        return totals;
      });
      console.log(JSON.stringify(counts));
    } finally {
      await db.end();
    }
  } catch {
    console.error(
      'Clinic roster preflight failed. Verify the private roster, cutoff, and protected owner mapping.',
    );
    process.exitCode = 1;
  }
}
