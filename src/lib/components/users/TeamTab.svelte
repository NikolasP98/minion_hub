<script lang="ts">
  import { recordActions } from '$lib/records/actions';
  import { onMount } from 'svelte';
  import { appLocale } from '$lib/utils/format';
  import { invalidate } from '$app/navigation';
  import { jsonMutation } from '$lib/api/json-mutation';
  import { isMemberSessionError } from '$lib/api/member-access';
  import * as m from '$lib/paraglide/messages';
  import { toastSuccess, toastError } from '$lib/state/ui/toast.svelte';
  import { invalidateAliases } from '$lib/state/features/aliases.svelte';
  import { can } from '$lib/state/features/permissions.svelte';
  import { iconSizes, Button, Badge, Dropdown, Spinner } from '$lib/components/ui';
  import type { DropdownItem } from '$lib/components/ui';
  import { MoreVertical, Check, X } from 'lucide-svelte';
  import UserEditor from './UserEditor.svelte';
  import MemberAccessControls from './MemberAccessControls.svelte';
  import JoinLinkForm from './JoinLinkForm.svelte';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';

  type OrgRef = { id: string; name: string; role: string };

  type UserRow = {
    id: string;
    email: string;
    displayName: string | null;
    role: 'user' | 'admin';
    alias: string | null;
    /** RBAC roles in the active org (member_roles, multi-role). */
    memberRoles: string[];
    createdAt: string | null;
    organizations?: OrgRef[];
  };

  type JoinLink = {
    id: string;
    token: string;
    organization_id: string;
    role: string;
    uses_count: number;
    max_uses: number | null;
    url: string;
  };

  type PendingRequest = {
    id: string;
    email: string;
    message?: string | null;
    organizationId?: string | null;
    requestedRole?: string | null;
    createdAt: string;
  };

  type RbacRole = { key: string; name: string; rank: number; description: string | null };

  type OrgOption = {
    id: string;
    name: string;
    roleModel?: 'legacy' | 'organization';
    defaultRoleKey?: string | null;
    roles?: { key: string; name: string }[];
  };

  interface Props {
    initialUsers?: UserRow[];
    rbacRoles?: RbacRole[];
    initialPendingRequests?: PendingRequest[];
    organizations?: OrgOption[];
  }
  let {
    initialUsers = [],
    rbacRoles = [],
    initialPendingRequests = [],
    organizations = [],
  }: Props = $props();
  const hasServerData = $derived(initialUsers.length > 0);

  // svelte-ignore state_referenced_locally
  let users = $state<UserRow[]>(initialUsers);
  let joinLinks = $state<JoinLink[]>([]);
  // svelte-ignore state_referenced_locally
  let pendingRequests = $state<PendingRequest[]>(initialPendingRequests);
  let loading = $state(false);
  let error = $state<string | null>(null);

  // Roster expansion is owned by the shared DataTable; `bind:expanded` lets the
  // kebab's "Edit profile" and the editor's Save/Cancel open/close a row.
  let rosterExpanded = $state(new Set<string>());
  function requestExpand(id: string | null) {
    rosterExpanded = new Set(id ? [id] : []);
  }

  async function saveProfile(userId: string, patch: Partial<UserRow>) {
    const res = await fetch(`/api/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toastError((d as { message?: string }).message ?? 'save failed');
      return;
    }
    users = users.map((u) => (u.id === userId ? { ...u, ...patch } : u));
    invalidateAliases();
    toastSuccess(m.users_team());
    requestExpand(null);
    void invalidate('settings:team');
  }

  // Join-link form lives in JoinLinkForm (shared with /team People → Invite).
  let showInvite = $state(false);

  // /api/users (the client-refresh fallback path) doesn't carry RBAC roles —
  // those only come from the settings/team server load. Default to [] so the
  // chip UI / ownerCount derivation never sees an undefined array.
  function normalizeUsers(list: UserRow[]): UserRow[] {
    return list.map((u) => ({ ...u, memberRoles: u.memberRoles ?? [] }));
  }

  async function load() {
    loading = true;
    error = null;
    try {
      const res = await fetch('/api/users');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { users: UserRow[] };
      users = normalizeUsers(data.users);
    } catch (e) {
      error = (e as Error).message;
    } finally {
      loading = false;
    }
  }

  async function loadJoinLinks() {
    try {
      const res = await fetch('/api/join-links');
      if (!res.ok) return;
      const data = (await res.json()) as { links: Omit<JoinLink, 'url'>[] };
      joinLinks = data.links.map((l) => ({
        ...l,
        url: `${location.origin}/join?token=${l.token}`,
      }));
    } catch {
      // non-fatal
    }
  }

  /** Members holding the `owner` role org-wide — guards the last-owner removal. */
  const ownerCount = $derived(users.filter((u) => u.memberRoles.includes('owner')).length);

  async function remove(userId: string) {
    if (!confirm(m.users_confirmRemove())) return;
    try {
      const res = await fetch(`/api/users/${userId}`, { method: 'DELETE' });
      if (res.ok) {
        users = users.filter((u) => u.id !== userId);
        invalidateAliases();
      } else {
        const d = await res.json().catch(() => ({}));
        error = (d as { message?: string }).message ?? m.users_errorRemove();
      }
    } catch {
      error = m.users_errorRemove();
    }
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // clipboard may be unavailable (insecure context) — non-fatal
    }
  }

  async function revokeLink(id: string) {
    try {
      const res = await fetch(`/api/join-links/${id}/revoke`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      joinLinks = joinLinks.filter((l) => l.id !== id);
      toastSuccess('Join link revoked');
    } catch {
      toastError('Could not revoke join link');
    }
  }

  // Approve / deny a pending join request. The Team tab's pending list is the
  // Supabase `join_request` system-of-record, so this hits the Supabase-backed
  // approve/deny endpoints (not the Turso-backed /api/join-requests/[id] path).
  let reviewingId = $state<string | null>(null);

  async function reviewRequest(req: PendingRequest, action: 'approve' | 'deny') {
    reviewingId = req.id;
    try {
      let res: Response;
      if (action === 'approve') {
        const organizationId = req.organizationId ?? organizations[0]?.id;
        if (!organizationId) {
          toastError('No organization to grant access to.');
          return;
        }
        // requested_role is legacy (always 'user' from the applicant's own
        // request) — approving as a real system role, defaulting to staff.
        const selectedOrg = organizations.find((o) => o.id === organizationId);
        const role =
          selectedOrg?.roleModel === 'organization'
            ? (selectedOrg.defaultRoleKey ?? undefined)
            : req.requestedRole === 'admin'
              ? 'admin'
              : 'staff';
        res = await fetch(`/api/join-requests/${req.id}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ organizationId, role }),
        });
      } else {
        res = await fetch(`/api/join-requests/${req.id}/deny`, { method: 'POST' });
      }
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error((d as { message?: string }).message ?? `HTTP ${res.status}`);
      }
      pendingRequests = pendingRequests.filter((r) => r.id !== req.id);
      if (action === 'approve') invalidateAliases();
      toastSuccess(action === 'approve' ? m.notif_approved() : m.notif_denied());
      void invalidate('settings:team');
    } catch (e) {
      toastError((e as Error).message);
    } finally {
      reviewingId = null;
    }
  }

  async function updateUserOrgs(userId: string, orgIds: string[]) {
    let sessionsEnded = true;
    try {
      await jsonMutation({
        input: `/api/users/${userId}`,
        init: {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ organizationIds: orgIds }),
        },
      });
    } catch (cause) {
      if (!isMemberSessionError(cause)) {
        toastError('Failed to update organizations');
        return;
      }
      sessionsEnded = false;
      toastError(cause.message);
    }

    // Refresh the committed membership even if sign-out failed.
    invalidateAliases();
    try {
      // Refresh local state
      const refreshed = await fetch('/api/users');
      if (refreshed.ok) {
        const data = (await refreshed.json()) as { users: UserRow[] };
        users = normalizeUsers(data.users);
      }
      if (sessionsEnded) toastSuccess('Organizations updated');
    } catch {
      if (sessionsEnded) toastError('Failed to update organizations');
    }
  }

  onMount(() => {
    if (!hasServerData) {
      load();
    }
    loadJoinLinks();
  });

  // ── DataTable column definitions (variant="plain": no search/menu/sort chrome) ──
  const rosterColumns: DataColumn<UserRow>[] = [
    { key: 'name', label: m.users_name(), sortable: false, fill: true },
    { key: 'roles', label: m.users_roles(), sortable: false },
    { key: 'company', label: 'Company', sortable: false },
  ];
  const joinLinkColumns: DataColumn<JoinLink>[] = [
    { key: 'url', label: 'Link', sortable: false, fill: true },
    { key: 'role', label: m.users_role(), sortable: false, width: 100 },
    { key: 'uses', label: 'Uses', sortable: false, width: 90 },
    { key: 'actions', label: '', sortable: false, align: 'right', width: 80 },
  ];
  const joinRequestColumns: DataColumn<PendingRequest>[] = [
    { key: 'email', label: m.users_email(), sortable: false, fill: true },
    { key: 'message', label: 'Message', sortable: false, width: 220 },
    { key: 'status', label: m.users_status(), sortable: false, width: 140 },
    { key: 'actions', label: '', sortable: false, align: 'right', width: 220 },
  ];
  const rosterMenuItems: DropdownItem[] = [
    { value: 'edit', label: 'Edit profile' },
    { value: 'permissions', label: 'Manage permissions' },
    { value: 'd', label: '', divider: true },
    { value: 'delete', label: 'Delete user', danger: true },
  ];
  function onRosterMenu(u: UserRow, v: string) {
    if (v === 'edit') requestExpand(u.id);
    else if (v === 'delete') remove(u.id);
    // 'permissions' stays a no-op placeholder — unchanged from before this migration.
  }
</script>

<div class="flex-1 overflow-y-auto p-6">
  <div class="max-w-3xl mx-auto">
    <!-- Header -->
    <div class="flex items-center justify-between mb-5">
      <h2 class="text-sm font-semibold text-foreground uppercase tracking-wider">
        {m.users_team()}
      </h2>
    </div>

    <!-- Error / loading -->
    {#if loading}
      <div
        class="text-muted text-xs py-8 text-center inline-flex items-center justify-center gap-1.5 w-full"
      >
        <Spinner size="xs" />
        {m.common_loading()}
      </div>
    {:else if error}
      <div class="text-destructive text-xs py-4">{error}</div>
    {:else}
      <div class="bg-card border border-border rounded-lg overflow-x-auto">
        {#snippet rosterNameCell(u: UserRow)}
          <div class="font-semibold text-foreground">{u.displayName ?? u.email}</div>
          {#if u.displayName}
            <div class="text-muted text-[length:var(--font-size-telemetry)] mt-0.5">
              {u.email}
            </div>
          {/if}
          {#if u.alias}
            <div class="text-link text-[length:var(--font-size-telemetry)] mt-0.5">
              @{u.alias}
            </div>
          {/if}
        {/snippet}
        {#snippet rosterRolesCell(u: UserRow)}
          <MemberAccessControls
            userId={u.id}
            platformRole={u.role}
            memberRoles={u.memberRoles}
            {rbacRoles}
            {ownerCount}
            onChange={(roles) =>
              (users = users.map((x) => (x.id === u.id ? { ...x, memberRoles: roles } : x)))}
            onError={(msg) => toastError(msg)}
          />
        {/snippet}
        {#snippet rosterCompanyCell(u: UserRow)}
          {#if organizations.length === 0}
            <span class="text-muted text-[length:var(--font-size-telemetry)]">—</span>
          {:else}
            <div class="flex items-center gap-1 flex-wrap max-w-[250px]">
              {#each organizations as org (org.id)}
                {@const isMember = (u.organizations ?? []).some((o) => o.id === org.id)}
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  class="inline-flex items-center px-1.5 py-0.5 rounded text-[length:var(--font-size-telemetry)] font-medium border cursor-pointer transition-colors
                    {isMember
                    ? 'bg-accent/15 text-link border-accent/30 hover:bg-accent/25'
                    : 'bg-bg2 text-muted-foreground border-border hover:border-[var(--color-border-strong)] hover:text-foreground'}"
                  onclick={() => {
                    const current = new Set((u.organizations ?? []).map((o) => o.id));
                    if (current.has(org.id)) {
                      current.delete(org.id);
                    } else {
                      current.add(org.id);
                    }
                    void updateUserOrgs(u.id, Array.from(current));
                  }}
                  title={isMember ? `Member of ${org.name}` : `Add to ${org.name}`}
                >
                  {org.name}
                </Button>
              {/each}
            </div>
          {/if}
        {/snippet}
        {#snippet rosterRowActions(u: UserRow)}
          <Dropdown items={rosterMenuItems} onSelect={(v) => onRosterMenu(u, v)} placement="left">
            {#snippet trigger()}
              <span
                class="inline-flex items-center justify-center text-muted hover:text-foreground transition-colors p-1 rounded-md hover:bg-bg2"
                aria-label={m.users_actions()}
              >
                <MoreVertical size={iconSizes.sm} aria-hidden="true" />
              </span>
            {/snippet}
          </Dropdown>
        {/snippet}
        <DataTable
          ariaLabel={m.users_team()}
          variant="plain"
          data={users}
          columns={rosterColumns}
          getRowId={(u) => u.id}
          emptyMessage={m.users_noUsers()}
          bind:expanded={rosterExpanded}
          {expandedContent}
          cells={{
            name: rosterNameCell,
            roles: rosterRolesCell,
            company: rosterCompanyCell,
          }}
          rowActions={rosterRowActions}
          rowContextMenu={(u) => recordActions(rosterMenuItems, (v) => onRosterMenu(u, v))}
          virtualize
          height="28rem"
        />
      </div>
      {#snippet expandedContent(u: UserRow)}
        <div class="px-4 py-4">
          <UserEditor
            user={u}
            onSave={(patch) => saveProfile(u.id, patch)}
            onCancel={() => requestExpand(null)}
          />
        </div>
      {/snippet}

      <!-- Invite section (below table) -->
      {#if can('users:invite')}
        <div class="mt-4 flex justify-end">
          <Button
            variant="primary"
            size="sm"
            class="text-xs px-3 py-1.5 rounded-md bg-accent text-accent-foreground border-none cursor-pointer font-[inherit] font-semibold hover:opacity-90 transition-opacity"
            onclick={() => (showInvite = !showInvite)}
          >
            {showInvite ? m.users_inviteCancelBtn() : m.users_inviteOpen()}
          </Button>
        </div>
      {/if}

      {#if showInvite}
        <div class="mt-3">
          <JoinLinkForm {organizations} onCreated={loadJoinLinks} />
          <p class="t-caption text-text-secondary">{m.roles_unionNotice()}</p>
        </div>
      {/if}
    {/if}

    <!-- Active join links & pending requests -->
    {#if joinLinks.length > 0 || pendingRequests.length > 0}
      <div class="mt-6">
        <h3 class="text-xs font-semibold text-muted uppercase tracking-wider mb-3">
          Pending Access
          {#if joinLinks.length + pendingRequests.length > 0}
            <span
              class="ml-1.5 inline-flex items-center justify-center w-4 h-4 rounded-full bg-accent/20 text-link text-[length:var(--font-size-telemetry)] font-bold"
              >{joinLinks.length + pendingRequests.length}</span
            >
          {/if}
        </h3>

        {#if joinLinks.length > 0}
          <div class="mb-3">
            <h4
              class="text-[length:var(--font-size-telemetry)] uppercase tracking-wider text-muted-foreground font-semibold mb-1.5"
            >
              Join Links
            </h4>
            <div class="bg-card border border-border rounded-lg overflow-x-auto">
              {#snippet linkUrlCell(link: JoinLink)}
                <Button
                  variant="ghost"
                  size="xs"
                  class="text-link hover:underline bg-transparent border-none cursor-pointer text-[length:var(--font-size-label)] font-mono p-0 max-w-[220px] truncate inline-block align-bottom"
                  title="Copy link"
                  onclick={() => copyLink(link.url)}
                >
                  {link.url}
                </Button>
              {/snippet}
              {#snippet linkRoleCell(link: JoinLink)}
                <span class="text-muted">{link.role}</span>
              {/snippet}
              {#snippet linkUsesCell(link: JoinLink)}
                <span class="text-muted"
                  >{link.uses_count}{link.max_uses != null ? `/${link.max_uses}` : ''}</span
                >
              {/snippet}
              {#snippet linkActionsCell(link: JoinLink)}
                <Button
                  variant="ghost"
                  size="xs"
                  class="text-muted hover:text-destructive transition-colors bg-transparent border-none cursor-pointer text-xs font-[inherit]"
                  onclick={() => revokeLink(link.id)}
                >
                  Revoke
                </Button>
              {/snippet}
              <DataTable
                ariaLabel={m.a11y_active_join_links()}
                variant="plain"
                data={joinLinks}
                columns={joinLinkColumns}
                getRowId={(link) => link.id}
                cells={{
                  url: linkUrlCell,
                  role: linkRoleCell,
                  uses: linkUsesCell,
                  actions: linkActionsCell,
                }}
              />
            </div>
          </div>
        {/if}

        {#if pendingRequests.length > 0}
          <div>
            <h4
              class="text-[length:var(--font-size-telemetry)] uppercase tracking-wider text-muted-foreground font-semibold mb-1.5"
            >
              Join Requests
            </h4>
            <div class="bg-card border border-border rounded-lg overflow-x-auto">
              {#snippet requestEmailCell(req: PendingRequest)}
                <span class="text-foreground">{req.email}</span>
              {/snippet}
              {#snippet requestMessageCell(req: PendingRequest)}
                <span class="text-muted max-w-[200px] truncate block">{req.message ?? '—'}</span>
              {/snippet}
              {#snippet requestStatusCell(_req: PendingRequest)}
                <Badge variant="semantic" value="warning" size="sm">Awaiting review</Badge>
              {/snippet}
              {#snippet requestActionsCell(req: PendingRequest)}
                <div class="flex items-center justify-end gap-2">
                  <span class="text-muted text-[length:var(--font-size-telemetry)] mr-1"
                    >{new Date(req.createdAt).toLocaleDateString(appLocale())}</span
                  >
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--font-size-label)] font-semibold bg-success/10 text-success border border-success/20 hover:bg-success/15 transition-colors cursor-pointer disabled:opacity-50"
                    disabled={reviewingId === req.id}
                    onclick={() => reviewRequest(req, 'approve')}
                    title={m.notif_approve()}
                  >
                    <Check size={iconSizes.sm} />
                    {m.notif_approve()}
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--font-size-label)] font-semibold bg-destructive/10 text-destructive border border-destructive/20 hover:bg-destructive/15 transition-colors cursor-pointer disabled:opacity-50"
                    disabled={reviewingId === req.id}
                    onclick={() => reviewRequest(req, 'deny')}
                    title={m.notif_deny()}
                  >
                    <X size={iconSizes.sm} />
                    {m.notif_deny()}
                  </Button>
                </div>
              {/snippet}
              <DataTable
                ariaLabel={m.a11y_pending_join_requests()}
                variant="plain"
                data={pendingRequests}
                columns={joinRequestColumns}
                getRowId={(req) => req.id}
                cells={{
                  email: requestEmailCell,
                  message: requestMessageCell,
                  status: requestStatusCell,
                  actions: requestActionsCell,
                }}
              />
            </div>
          </div>
        {/if}
      </div>
    {/if}
  </div>
</div>
