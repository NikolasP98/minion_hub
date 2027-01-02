/**
 * The fallback page of every member in every organization: no role, page rule or menu setting closes
 * or hides it, so a member refused elsewhere always has somewhere to land.
 */
export const HOME_PATH = '/home';

/**
 * Pages every member opens whatever page rule is stored for them: the fallback page and the
 * member's own notification feed (its notices stay filtered one by one). Stored rules for these
 * pages are ignored, and no access switch is offered for them.
 */
export const ALWAYS_OPEN_PATHS: ReadonlySet<string> = new Set([HOME_PATH, '/notifications']);

/** Query parameter that makes Home say why the member landed there (set by the server guard). */
export const DENIED_PAGE_PARAM = 'notice';
export const DENIED_PAGE_VALUE = 'no-access';
