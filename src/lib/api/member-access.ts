import { ApiError } from './fetch-json';

export const MEMBER_SESSIONS_NOT_ENDED = 'member_sessions_not_ended';

export function isMemberSessionError(cause: unknown): cause is ApiError {
  if (!(cause instanceof ApiError)) return false;
  const { details } = cause;
  return (
    !!details &&
    typeof details === 'object' &&
    'code' in details &&
    details.code === MEMBER_SESSIONS_NOT_ENDED
  );
}
