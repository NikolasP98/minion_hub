export const BUILD_CHANNEL_COOKIE = 'minion-build-channel';
export const DEV_GATEWAY_COOKIE = 'minion-dev-gateway';
export const DEV_GATEWAY_HEADER = 'x-minion-dev-gateway';
export const DEV_GATEWAY_UNSELECTED = 'unselected';
export const GATEWAY_PRODUCTION = 'prd';

let tabGatewayId: string | null = null;

/** A document can keep its own DEV socket while another tab writes the session cookie. */
export function setTabDevGateway(id: string | null): void {
  tabGatewayId = id;
}

export function installDevGatewayRequestScope(): void {
  const fetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (tabGatewayId === null) return fetch(input, init);
    if (
      tabGatewayId === GATEWAY_PRODUCTION &&
      !document.cookie.split('; ').includes(`${BUILD_CHANNEL_COOKIE}=dev`)
    )
      return fetch(input, init);
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== location.origin) return fetch(input, init);

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(DEV_GATEWAY_HEADER, tabGatewayId);
    return fetch(input, { ...init, headers });
  };
}
