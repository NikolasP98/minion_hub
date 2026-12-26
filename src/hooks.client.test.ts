import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleError, init } from './hooks.client';

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  capture: vi.fn(),
  captureException: vi.fn(),
  to: null as { url: URL } | null,
}));
vi.mock('posthog-js', () => ({ default: sdk }));
vi.mock('$env/static/public', () => ({
  PUBLIC_POSTHOG_KEY: 'test-key',
  PUBLIC_POSTHOG_HOST: 'https://posthog.invalid',
}));
// The screen cache (spec 205 F2) has its own tests; these cover analytics only.
vi.mock('$lib/shell/screen-cache.svelte', () => ({ installScreenCache: vi.fn() }));
vi.mock('$app/state', () => ({
  navigating: {
    get to() {
      return sdk.to;
    },
  },
}));

const origin = 'https://hub.example.test';
const target = new URL('/en/crm/private-id?private=secret#fragment', origin);
const event = {
  url: target,
  route: { id: '/(app)/crm/[contactId]' },
  params: { contactId: 'private-id' },
} satisfies Parameters<typeof handleError>[0]['event'];
const idle = vi.fn();
const reload = vi.fn();
const assign = vi.fn();
const loc = {
  href: origin + '/',
  origin,
  hostname: 'hub.example.test',
  get pathname() {
    return new URL(this.href).pathname;
  },
  reload,
  assign,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_DESKTOP', '');
  loc.href = origin + '/';
  loc.hostname = 'hub.example.test';
  sdk.to = null;
  vi.stubGlobal('location', loc);
  vi.stubGlobal('window', { location: loc, posthog: sdk, requestIdleCallback: idle });
  vi.stubGlobal('requestIdleCallback', idle);
  vi.stubGlobal('navigator', { onLine: true });
  const data = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function report(error: unknown, status = 500, message = 'Internal Error') {
  return handleError({ error, status, message, event });
}

describe('client error reporting', () => {
  it.each([
    { dev: true, hostname: 'hub.example.test' },
    { dev: false, hostname: 'localhost' },
    { dev: false, hostname: '127.0.0.1' },
    { dev: false, hostname: '[::1]' },
  ])(
    'does not initialize or report analytics from $hostname (DEV=$dev)',
    async ({ dev, hostname }) => {
      vi.stubEnv('DEV', dev);
      loc.hostname = hostname;
      init();
      await report(new Error('test'));
      expect(idle).not.toHaveBeenCalled();
      expect(sdk.captureException).not.toHaveBeenCalled();
    },
  );

  it('still starts production analytics and reports unexpected errors', async () => {
    init();
    expect(idle).toHaveBeenCalledOnce();
    idle.mock.calls[0][0]();
    await vi.dynamicImportSettled();
    expect(sdk.init).toHaveBeenCalledWith(
      'test-key',
      expect.objectContaining({ capture_exceptions: true }),
    );
    const error = new Error('unexpected');
    await report(error);
    expect(sdk.captureException).toHaveBeenCalledWith(error, {
      status: 500,
      route: event.route.id,
    });
  });

  it('masks all replay text and typed input, drops autocapture text and console logs, and keeps clicks and timings', async () => {
    init();
    idle.mock.calls[0][0]();
    await vi.dynamicImportSettled();
    const options = sdk.init.mock.calls[0][1];
    expect(options).toMatchObject({
      session_recording: { maskAllInputs: true, maskTextSelector: '*' },
      mask_all_text: true,
      enable_recording_console_log: false,
      capture_performance: { web_vitals: true },
    });
    expect(options).not.toHaveProperty('autocapture', false);
    expect(options).not.toHaveProperty('disable_session_recording', true);
  });

  it('uses a server preload node status and reports a typed error with the destination route template', async () => {
    const error = { type: 'error', status: 503, error: { message: 'private response detail' } };
    expect(await report(error)).toEqual({ status: 503, message: 'Internal Error' });
    expect(sdk.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'SvelteKit route data request failed' }),
      { status: 503, route: event.route.id },
    );
    expect(sdk.captureException.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('keeps clinic document startup, navigation and errors out of console and analytics', async () => {
    const clinic = new URL('/es/clinic/workflows', origin);
    init();
    expect(idle).toHaveBeenCalledOnce();
    loc.href = clinic.href;
    idle.mock.calls[0][0]();
    await vi.dynamicImportSettled();
    init();
    await report(new Error('Synthetic protected detail'));
    loc.href = origin + '/';
    await handleError({
      error: new Error('Synthetic protected preload'),
      status: 500,
      message: 'Internal Error',
      event: { ...event, url: clinic },
    });
    expect(idle).toHaveBeenCalledOnce();
    expect(console.error).not.toHaveBeenCalled();
    expect(sdk.init).not.toHaveBeenCalled();
    expect(sdk.captureException).not.toHaveBeenCalled();
  });

  it('does not report a 4xx server preload, even when the outer hook status is 500', async () => {
    expect(await report({ type: 'error', status: 403, error: { message: 'Forbidden' } })).toEqual({
      status: 403,
      message: 'Internal Error',
    });
    expect(sdk.captureException).not.toHaveBeenCalled();
  });

  it('does not report a plain client 404 and still returns it to SvelteKit', async () => {
    expect(await report(new Error('Not found'), 404, 'Not Found')).toEqual({
      status: 404,
      message: 'Not Found',
    });
    expect(sdk.captureException).not.toHaveBeenCalled();
  });
});

describe('stale deploy recovery', () => {
  const stale = new TypeError(
    'Failed to fetch dynamically imported module: https://hub.example.test/_app/immutable/nodes/4.old.js',
  );

  it('uses the real exception message to reload the current document only once and leaves no exception', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000);
    loc.href = target.href;
    await report(stale);
    // The second document can also load slowly. A time-only guard would
    // reload forever when a broken deployment takes over a minute to fail.
    vi.setSystemTime(62_000);
    await report(stale);
    expect(reload).toHaveBeenCalledOnce();
    expect(sdk.capture).toHaveBeenCalledExactlyOnceWith('app_chunk_reload', { status: 500 });
    expect(sdk.captureException).not.toHaveBeenCalled();
  });

  it('does not reload on a hover preload, but can load that destination after an accepted navigation', async () => {
    await report(stale);
    expect(reload).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    sdk.to = { url: target };
    await report(stale);
    expect(assign).toHaveBeenCalledExactlyOnceWith(target.href);
    expect(sdk.captureException).not.toHaveBeenCalled();
  });

  it('does not reload offline or when the reload guard cannot persist', async () => {
    loc.href = target.href;
    vi.stubGlobal('navigator', { onLine: false });
    await report(stale);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('storage disabled');
      },
    });
    await report(stale);
    expect(reload).not.toHaveBeenCalled();
    expect(sdk.captureException).not.toHaveBeenCalled();
  });
});
