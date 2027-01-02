/** Sentry attaches request bodies by itself; the body of a void holds what a person wrote. Path only. */
const VOID_SALE_URL = /^[^?#]*\/api\/pos\/tickets\/[^/?#]+\/void\/?(?:[?#]|$)/;

/** Sentry's standard Authorization scrubber does not know our forwarded user JWT header. */
export function redactGatewayCredential<
  T extends { request?: { headers?: Record<string, string>; url?: string; data?: unknown } },
>(event: T): T {
  if (event.request?.data !== undefined && VOID_SALE_URL.test(event.request.url ?? ''))
    event = { ...event, request: { ...event.request, data: undefined } };
  if (!event.request?.headers) return event;
  const headers = Object.fromEntries(
    Object.entries(event.request.headers).filter(
      ([key]) => key.toLowerCase() !== 'x-minion-user-jwt',
    ),
  );
  return { ...event, request: { ...event.request, headers } };
}
