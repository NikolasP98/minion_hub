/**
 * The fallback page of every member in every organization: no role, page rule or menu setting closes
 * or hides it, so a member refused elsewhere always has somewhere to land.
 */
export const HOME_PATH = '/home';

/** Query parameter that makes Home say why the member landed there (set by the server guard). */
export const DENIED_PAGE_PARAM = 'notice';
export const DENIED_PAGE_VALUE = 'no-access';
