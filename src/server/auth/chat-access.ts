import { error } from '@sveltejs/kit';
import { requireAuth } from './authorize';
import { isSimulating } from './effective-authority';
import {
  canAuditOrganizationChats,
  loadCanonicalMembershipRole,
} from '$server/services/canonical-directory.service';
import { getBoundPersonalAssistant } from '$server/services/personal-agent.service';

export async function requireStoredChatMembership(locals: App.Locals, tenantId: string) {
  const user = requireAuth(locals);
  const platform = user.role === 'admin' && !isSimulating();
  const profileId = user.supabaseId;
  if (platform) return { user, platform, audit: true, profileId };
  const role = profileId ? await loadCanonicalMembershipRole(profileId, tenantId) : null;
  if (!role) denyStoredChat();
  return { user, platform, audit: !isSimulating() && canAuditOrganizationChats(role), profileId };
}

export async function storedChatAccess(locals: App.Locals, tenantId: string, serverId?: string) {
  const access = await requireStoredChatMembership(locals, tenantId);
  const own =
    !access.platform && access.profileId
      ? await getBoundPersonalAssistant(access.profileId, tenantId, serverId)
      : null;
  return { ...access, own };
}

export function chatKeyAgent(key: string): string | undefined {
  return /^agent:([a-z0-9_-]+):.+$/i.exec(key)?.[1]?.toLowerCase();
}

export function denyStoredChat(): never {
  throw error(403, "This role cannot open another person's conversation");
}

export function requireOwnStoredChat(
  access: Awaited<ReturnType<typeof storedChatAccess>>,
  agentId: string | undefined,
): void {
  if (access.platform) return;
  if (!agentId || access.own?.agentId.toLowerCase() !== agentId.toLowerCase()) denyStoredChat();
}
