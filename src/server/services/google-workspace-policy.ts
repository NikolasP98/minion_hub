import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { effectiveWorkspace, workspaceOff } from '$lib/services/workspace-availability';

// Neither service has a reviewed implementation in this release. A settings change
// alone cannot qualify old grants or the retired, mixed-credential protocol.
export const googleWorkspaceAvailability = () =>
  effectiveWorkspace(
    {
      GOOGLE_CALENDAR_ENABLED: env.GOOGLE_CALENDAR_ENABLED,
      GOOGLE_GMAIL_ENABLED: env.GOOGLE_GMAIL_ENABLED,
    },
    workspaceOff,
  );

export function requireGoogleWorkspace(service: 'calendar' | 'gmail') {
  if (!googleWorkspaceAvailability()[service]) error(503, 'Google Workspace is unavailable.');
}
