import { error } from '@sveltejs/kit';
import { getPgClient } from '$server/db/pg-pool';
import { MEMBER_SESSIONS_NOT_ENDED } from '$lib/api/member-access';
import * as m from '$lib/paraglide/messages';

/** Run after the access write commits so a sign-out error cannot roll it back. */
export async function endMemberSessions(profileId: string): Promise<void> {
  try {
    await getPgClient()`delete from auth.sessions where user_id=${profileId}::uuid`;
  } catch (cause) {
    console.error('[member-sessions] Could not end sessions for profile', profileId, cause);
    throw error(500, {
      code: MEMBER_SESSIONS_NOT_ENDED,
      message: m.users_memberSessionsNotEnded(),
    });
  }
}
