import { loadOrganizationRolePolicy } from '$server/services/organization-role-policy';
import type { PageServerLoad } from './$types';
import type { CustomPropertyBundle } from '$lib/tables/custom-properties';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { isModuleEnabled } from '$server/services/modules.service';
import {
  getOrgMemberRolesAll,
  hasOrgCapability,
  listRoleCatalog,
  resolveMemberRoleKeys,
  shouldMaskSensitive,
} from '$server/services/rbac.service';
import {
  getResourceSchedules,
  listEventTypes,
  listResources,
} from '$server/services/scheduling.service';
import { listBookings } from '$server/services/scheduling-bookings.service';
import {
  listEmployees,
  listHolidays,
  listLeaveTypes,
  listAllocations,
  listLeaveRequests,
  getHrSettings,
} from '$server/services/hr.service';
import { listUsers } from '$server/services/user.service';
import { loadCustomPropertyBundle } from '$server/services/custom-property-bundle.service';
import {
  DEFAULT_SCHEDULING_TIME_ZONE,
  schedulingTimeZone,
} from '$lib/components/scheduling/calendar-window';
import { dateKeyAddDays, instantDateKey } from '$lib/time/zoned';
import { teamCalendarWindow } from '$lib/components/team/team-calendar-window';
const unavailableCustomProperties: CustomPropertyBundle = {
  definitions: [],
  values: {},
  recordAccess: {},
  canManage: false,
  canEdit: false,
};

/**
 * /team — HR system of record (spec 2026-09-02-hub-team-hr-module-spec S2–S4).
 * Feeds the People (roster + availability + access) / Time off / Rooms tabs.
 * Access data (role catalog, per-member RBAC roles, orgs for join links) only
 * loads for users.manage holders — the People detail hides the section otherwise.
 */
export const load: PageServerLoad = async ({ locals, depends, parent }) => {
  const ctx = await datasetCtx(locals, 'scheduling');
  if (isDenied(ctx)) return { scheduling: ctx }; // rendered by DataSource (spec 039)
  depends('team:data');
  // AvailabilityEditor invalidates this key after saving weekly hours.
  depends('scheduling:data');

  const hrEnabled = await isModuleEnabled(ctx, 'scheduling');
  const myProfileId = locals.user?.supabaseId ?? null;

  // Org members (Supabase profiles). Degrade to [] so the page still renders.
  const members = locals.tenantCtx
    ? await listUsers(locals.tenantCtx).catch((e) => {
        console.warn('[team] listUsers failed, degrading:', e);
        return [] as Awaited<ReturnType<typeof listUsers>>;
      })
    : [];
  // Access controls (People → Access section) — same sources as settings/team.
  const manageUsers = await hasOrgCapability(locals, 'users', 'manage');
  const tenantCtx = locals.tenantCtx;
  const [rbacRoles, memberRoleMap] =
    manageUsers && tenantCtx
      ? await Promise.all([
          listRoleCatalog(tenantCtx.tenantId).catch((e) => {
            console.warn('[team] listRoleCatalog failed, degrading:', e);
            return [] as Awaited<ReturnType<typeof listRoleCatalog>>;
          }),
          getOrgMemberRolesAll(tenantCtx.tenantId).catch((e) => {
            console.warn('[team] getOrgMemberRolesAll failed, degrading:', e);
            return new Map<string, string[]>();
          }),
        ])
      : [[], new Map<string, string[]>()];
  const policy =
    manageUsers && tenantCtx ? await loadOrganizationRolePolicy(tenantCtx.tenantId) : null;
  const memberRows = members.map((u) => ({
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    role: u.role,
    accountType: u.accountType,
    // Unassigned shows the role that counts (mirrors settings/team).
    memberRoles: policy
      ? (memberRoleMap.get(u.id) ??
        resolveMemberRoleKeys(
          [],
          u.organizations.find((o) => o.id === tenantCtx?.tenantId)?.role,
          policy.roleModel,
        ))
      : [],
  }));
  const rbacRoleRows = rbacRoles.map((r) => ({
    key: r.key,
    name: r.name,
    rank: r.rank,
    description: r.description,
  }));
  // Join links target the caller's own active org only (D4: this used to be
  // every org in the system via listOrganizations(), which ignored ctx).
  let organizationRows: Array<{
    id: string;
    name: string;
    roleModel?: 'legacy' | 'organization';
    defaultRoleKey?: string | null;
    roles?: typeof rbacRoleRows;
  }> = [];
  if (policy) {
    const { organizations: allOrgs, activeOrgId } = await parent();
    const activeOrg = allOrgs.find((o) => o.id === activeOrgId);
    organizationRows = activeOrg
      ? [
          {
            id: activeOrg.id,
            name: activeOrg.name,
            roleModel: policy.roleModel,
            defaultRoleKey: policy.defaultRoleKey,
            roles: rbacRoleRows.filter(
              (r) =>
                policy.roleModel === 'organization' ||
                ['admin', 'manager', 'staff', 'viewer'].includes(r.key),
            ),
          },
        ]
      : [];
  }

  if (!hrEnabled) {
    const fallbackToday = instantDateKey(new Date(), DEFAULT_SCHEDULING_TIME_ZONE);
    return {
      scheduling: {
        hrEnabled: false as const,
        myProfileId,
        members: memberRows,
        rbacRoles: rbacRoleRows,
        organizations: organizationRows,
        weekStart: dateKeyAddDays(fallbackToday, -3) ?? fallbackToday,
        myEmployeeId: null,
        employees: [],
        resources: [],
        schedules: {},
        eventTypes: [],
        bookings: [],
        holidays: [],
        hrSettings: { weeklyOff: [], country: null },
        leaveTypes: [],
        allocations: [],
        requests: [],
        customProperties: unavailableCustomProperties,
      },
    };
  }

  const allResources = await listResources(ctx);
  const orgTz = schedulingTimeZone(allResources);
  const teamWindow = teamCalendarWindow(orgTz);

  const [employees, holidays, leaveTypes, allocations, requests, eventTypes, bookings, hrSettings] =
    await Promise.all([
      listEmployees(ctx, { includeLeft: true }),
      listHolidays(ctx, teamWindow.yearStart, teamWindow.yearEnd),
      listLeaveTypes(ctx),
      listAllocations(ctx),
      listLeaveRequests(ctx, { from: teamWindow.yearStart, to: teamWindow.yearEnd }),
      listEventTypes(ctx),
      listBookings(ctx, {
        from: teamWindow.from,
        to: teamWindow.to,
        status: ['accepted', 'pending', 'completed'],
        limit: 1000,
        maskAttendeePii: await shouldMaskSensitive(locals, 'scheduling'),
      }),
      getHrSettings(ctx),
    ]);

  // Rooms & equipment: non-staff resources (spec §2 — no employee row, ever).
  const resources = allResources.filter((r) => r.kind !== 'staff');
  const scheduleIds = [
    ...employees.flatMap((e) => (e.resourceId ? [e.resourceId] : [])),
    ...resources.map((r) => r.id),
  ];
  const scheduleRows = await getResourceSchedules(ctx, scheduleIds);
  const schedules = Object.fromEntries(scheduleIds.map((id, i) => [id, scheduleRows[i] ?? null]));

  const employeeRows = employees.map((e) => ({
    id: e.id,
    profileId: e.profileId,
    resourceId: e.resourceId,
    name: e.name,
    email: e.email,
    designation: e.designation,
    department: e.department,
    employmentType: e.employmentType,
    status: e.status as 'active' | 'left',
    joinedOn: e.joinedOn,
    leftOn: e.leftOn,
    color: e.resource?.color ?? null,
    updatedAt: e.updatedAt,
  }));
  const enrolledProfiles = new Set(
    employeeRows.flatMap((employee) => (employee.profileId ? [employee.profileId] : [])),
  );
  const customProperties = await loadCustomPropertyBundle(locals, ctx, 'team.people', [
    ...employeeRows.map((employee) => employee.id),
    ...memberRows.flatMap((member) =>
      member.accountType !== 'service' && !enrolledProfiles.has(member.id)
        ? [`member:${member.id}`]
        : [],
    ),
  ]);

  return {
    scheduling: {
      hrEnabled: true as const,
      myProfileId,
      // The viewer's own employee row — approve/reject are hidden on their own requests.
      myEmployeeId: myProfileId
        ? (employees.find((e) => e.profileId === myProfileId)?.id ?? null)
        : null,
      members: memberRows,
      rbacRoles: rbacRoleRows,
      organizations: organizationRows,
      orgTz,
      weekStart: teamWindow.weekStart,
      employees: employeeRows,
      customProperties,
      resources: resources.map((r) => ({
        id: r.id,
        name: r.name,
        kind: (r.kind === 'equipment' ? 'equipment' : 'room') as 'room' | 'equipment',
        color: r.color,
        active: r.active,
      })),
      schedules,
      eventTypes: eventTypes.map((e) => ({ id: e.id, title: e.title })),
      bookings: bookings.map((b) => ({
        id: b.id,
        resourceId: b.resourceId,
        eventTypeId: b.eventTypeId,
        start: b.startTime.toISOString(),
        end: b.endTime.toISOString(),
        status: b.status,
        attendeeName: b.attendeeName,
      })),
      holidays: holidays.map((h) => ({
        id: h.id,
        date: h.date,
        name: h.name,
        source: h.source,
        sourceKey: h.sourceKey,
        enabled: h.enabled,
      })),
      hrSettings,
      leaveTypes: leaveTypes
        .filter((t) => t.active)
        .map((t) => ({ id: t.id, code: t.code, name: t.name, paid: t.paid })),
      allocations: allocations.map((a) => ({
        id: a.id,
        employeeId: a.employeeId,
        leaveTypeId: a.leaveTypeId,
        periodStart: a.periodStart,
        periodEnd: a.periodEnd,
        days: Number(a.days),
      })),
      requests: requests.map((r) => ({
        id: r.id,
        employeeId: r.employeeId,
        leaveTypeId: r.leaveTypeId,
        fromDate: r.fromDate,
        toDate: r.toDate,
        halfDay: r.halfDay,
        days: Number(r.days),
        reason: r.reason,
        status: r.status as 'pending' | 'approved' | 'rejected' | 'cancelled',
        decidedBy: r.decidedBy,
        decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
      })),
    },
  };
};
