import { ApiError } from './fetch-json';

export const MEMBER_SESSIONS_NOT_ENDED = 'member_sessions_not_ended';

/** The member needs another role before this one can be taken away. */
export const MEMBER_ROLE_NEEDED = 'member_role_needed';

export function isMemberSessionError(cause: unknown): cause is ApiError {
  return hasCode(cause, MEMBER_SESSIONS_NOT_ENDED);
}

export function isMemberRoleNeededError(cause: unknown): cause is ApiError {
  return hasCode(cause, MEMBER_ROLE_NEEDED);
}

function hasCode(cause: unknown, code: string): boolean {
  if (!(cause instanceof ApiError)) return false;
  const { details } = cause;
  return !!details && typeof details === 'object' && 'code' in details && details.code === code;
}
