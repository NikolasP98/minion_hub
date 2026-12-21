// @vitest-environment happy-dom
/** Spec 139 S3: the wait-time field and the two notices on the reminders settings page. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { tick, type ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import PageBody from './PageBody.svelte';
import { waSenderFixtures } from '../../../../../tests/fixtures/plugin-off/senders';

vi.mock('$app/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$app/environment')>()),
  browser: true,
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(), goto: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));
const features = vi.hoisted(() => ({ aiProactive: false }));
vi.mock('$lib/access/premium', () => ({ hasFeature: () => features.aiProactive }));

type Data = ComponentProps<typeof PageBody>['data'];
const account = (over: Record<string, unknown> = {}) => ({
  channel: 'whatsapp',
  accountId: 'acct-1',
  name: 'Synthetic Reception',
  phone: null,
  enabled: true,
  linked: true,
  ...over,
});
const data = (over: Record<string, unknown> = {}, cfg: Record<string, unknown> = {}): Data =>
  ({
    config: {
      enabled: true,
      stages: [],
      channels: [{ channel: 'whatsapp', accountId: 'acct-1' }],
      channel: 'whatsapp',
      accountId: null,
      personalize: false,
      inferConfirmation: false,
      fromName: null,
      negationWaitHours: 24,
      ...cfg,
    },
    activity: { counts: { sent: 0, failed: 0, skipped: 0 }, recent: [] },
    channels: [account()],
    channelsChecked: true,
    ...over,
  }) as unknown as Data;

let puts: Array<Record<string, unknown>>;
let putStatus = 200;
beforeEach(() => {
  features.aiProactive = false;
  pluginNavState.off = [];
  puts = [];
  putStatus = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
        return Response.json({ ok: putStatus === 200 }, { status: putStatus });
      }
      return Response.json({});
    }),
  );
});
afterEach(() => {
  cleanup();
  pluginNavState.off = null;
  vi.unstubAllGlobals();
});

it.each(['refused', 'empty', 'network error'] as const)(
  'does not automatically retry a %s preview, while explicit Regenerate can retry',
  async (outcome) => {
    features.aiProactive = true;
    const pending: Array<{ resolve: (value: Response) => void; reject: (reason: Error) => void }> =
      [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url !== '/api/scheduling/reminders/preview') return Promise.resolve(Response.json({}));
        return new Promise<Response>((resolve, reject) => pending.push({ resolve, reject }));
      }),
    );
    const view = render(PageBody, { data: data({}, { personalize: true }) });
    await waitFor(() => expect(pending).toHaveLength(1));
    if (outcome === 'network error') pending[0].reject(new Error('Synthetic preview unavailable'));
    else pending[0].resolve(Response.json({}, { status: outcome === 'refused' ? 403 : 200 }));
    for (let turn = 0; turn < 4; turn++) {
      await Promise.resolve();
      await tick();
    }
    expect(pending, 'one initial preview attempt after its result settles').toHaveLength(1);
    const regenerate = view.getByRole('button', { name: m.sched_rem_regenerate() });
    expect(regenerate.getAttribute('aria-busy')).not.toBe('true');
    await fireEvent.click(regenerate);
    await waitFor(() => expect(pending).toHaveLength(2));
    pending[1].resolve(Response.json({ text: 'Synthetic manually regenerated preview' }));
    await waitFor(() =>
      expect(view.getByText('Synthetic manually regenerated preview')).toBeTruthy(),
    );
    expect(pending).toHaveLength(2);
  },
);

describe('reminders settings notices', () => {
  it('shows none when everything is fine', () => {
    const v = render(PageBody, { data: data() });
    expect(v.queryByText(/Reminders are off/)).toBeNull();
    expect(v.queryByText(/WhatsApp disconnected/)).toBeNull();
    expect(v.queryByText(/could not check/)).toBeNull();
  });

  it('"Reminders are off" when the agent is disabled', () => {
    const v = render(PageBody, { data: data({}, { enabled: false }) });
    expect(
      v.getByText(/Reminders are off\. Clients receive no messages or follow-up\./),
    ).toBeTruthy();
  });

  it('"WhatsApp disconnected" names the chosen account that is not linked', () => {
    const v = render(PageBody, { data: data({ channels: [account({ linked: false })] }) });
    expect(
      v.getByText(/WhatsApp disconnected\. The number “Synthetic Reception” is not linked/),
    ).toBeTruthy();
  });

  it('an unlinked account that was NOT chosen raises nothing', () => {
    const v = render(PageBody, {
      data: data({ channels: [account({ accountId: 'other', linked: false })] }),
    });
    expect(v.queryByText(/WhatsApp disconnected/)).toBeNull();
  });

  it('says so when the gateway did not answer, and stays silent for a viewer without channels access', () => {
    const unchecked = render(PageBody, { data: data({ channelsChecked: false, channels: [] }) });
    expect(unchecked.getByText(/We could not check the WhatsApp connection/)).toBeTruthy();
    cleanup();
    const denied = render(PageBody, { data: data({ channelsChecked: null, channels: [] }) });
    expect(denied.queryByText(/could not check/)).toBeNull();
  });

  it('explains hidden accounts and lets staff replace a saved unavailable sender', async () => {
    const v = render(PageBody, {
      data: data(
        { hasUntaggedAccounts: true },
        { channels: [{ channel: 'whatsapp', accountId: 'old-sender' }] },
      ),
    });
    expect(v.getByText(/accounts are hidden because they have no organization tag/)).toBeTruthy();
    expect(v.getByText(/A saved sender is unavailable/)).toBeTruthy();
    expect(puts).toEqual([]);
    await fireEvent.click(v.getByRole('button', { name: /Synthetic Reception/ }));
    await waitFor(() =>
      expect(puts).toEqual([{ channels: [{ channel: 'whatsapp', accountId: 'acct-1' }] }]),
    );
  });
});

describe('agent wait time', () => {
  const field = (v: { container: HTMLElement }) =>
    within(v.container).getByRole('spinbutton', {
      name: m.sched_rem_wait_label(),
    }) as HTMLInputElement;

  it('shows the saved hours', () => {
    const input = field(render(PageBody, { data: data({}, { negationWaitHours: 12 }) }));
    expect(input.value).toBe('12');
    expect(input.getAttribute('aria-describedby')).toBe('sched-rem-wait-help');
  });

  it('saves a valid value on blur', async () => {
    const v = render(PageBody, { data: data() });
    const input = field(v);
    input.focus();
    await fireEvent.input(input, { target: { value: '12' } });
    input.blur();
    await waitFor(() => expect(puts).toEqual([{ negationWaitHours: 12 }]));
  });

  it('saves the input event from a native step on blur', async () => {
    const input = field(render(PageBody, { data: data({}, { negationWaitHours: 12 }) }));
    input.focus();
    // The DOM harness does not perform the default action of a keydown.
    // Browser keyboard and step parity are covered by the S7 receipt suite.
    input.stepUp();
    expect(input.value).toBe('13');
    await fireEvent.input(input);
    input.blur();
    await waitFor(() => expect(puts).toEqual([{ negationWaitHours: 13 }]));
  });

  it('refuses 0 and 169 with the range message and sends nothing', async () => {
    const v = render(PageBody, { data: data() });
    const input = field(v);
    for (const bad of ['0', '169', '2.5', '']) {
      input.focus();
      await fireEvent.input(input, { target: { value: bad } });
      input.blur();
      expect(v.getByText(/The wait time is 1 to 168 hours\./)).toBeTruthy();
      expect(input.getAttribute('aria-invalid')).toBe('true');
    }
    expect(puts).toEqual([]);
  });
});

describe('test mode (spec 139 §7)', () => {
  const box = (v: { container: HTMLElement }) =>
    v.container.querySelector<HTMLTextAreaElement>('#sched-rem-test-phones')!;
  const saveBtn = (v: { getByRole: (r: string, o: object) => HTMLElement }) =>
    v.getByRole('button', { name: 'Save list' });

  it('no list: no banner; a saved list: the banner says only those phones receive reminders', () => {
    expect(render(PageBody, { data: data() }).queryByText(/Test mode is on/)).toBeNull();
    cleanup();
    const v = render(PageBody, { data: data({}, { testPhones: ['12025550101', '12025550102'] }) });
    expect(v.getByText(/Test mode is on: reminders only go to the 2 listed phones\./)).toBeTruthy();
    expect(box(v).value).toBe('12025550101\n12025550102');
  });

  it('saves the typed list, and an emptied list turns test mode off', async () => {
    const v = render(PageBody, { data: data() });
    await fireEvent.input(box(v), { target: { value: '+1 202 555 0101\n' } });
    await fireEvent.click(saveBtn(v));
    await waitFor(() => expect(puts).toEqual([{ testPhones: ['+1 202 555 0101'] }]));
    cleanup();
    puts = [];
    const on = render(PageBody, { data: data({}, { testPhones: ['12025550101'] }) });
    await fireEvent.input(box(on), { target: { value: '' } });
    await fireEvent.click(saveBtn(on));
    await waitFor(() => expect(puts).toEqual([{ testPhones: null }]));
  });

  it('a malformed phone shows why and cannot be saved', async () => {
    const v = render(PageBody, { data: data() });
    await fireEvent.input(box(v), { target: { value: '12345' } });
    expect(v.getByText(/“12345” is not a valid phone/)).toBeTruthy();
    expect((saveBtn(v) as HTMLButtonElement).disabled).toBe(true);
    expect(puts).toEqual([]);
  });
});

describe('test mode keyboard (spec 139 §7)', () => {
  it('after a save the disabled button does not drop focus to the page', async () => {
    const v = render(PageBody, { data: data() });
    const ta = v.container.querySelector<HTMLTextAreaElement>('#sched-rem-test-phones')!;
    await fireEvent.input(ta, { target: { value: '+1 202 555 0101' } });
    const btn = v.getByRole('button', { name: 'Save list' });
    btn.focus();
    await fireEvent.click(btn);
    await waitFor(() => expect(puts).toHaveLength(1));
    await waitFor(() => expect(document.activeElement).toBe(ta));
  });
});

it.each([
  [true, [{ key: 'confirmation', enabled: true }], 'Still sends on WhatsApp (plugin off)'],
  [true, [{ key: 'confirmation', enabled: false }], 'Off. Its channel is turned off.'],
  [false, [{ key: 'confirmation', enabled: true }], 'Off. Its channel is turned off.'],
] as const)(
  'T031 projects the stored Off sender with reminders enabled %s and the saved stages',
  (enabled, stages, text) => {
    pluginNavState.off = ['whatsapp'];
    const view = render(PageBody, { data: data({}, { enabled, stages }) });
    expect(view.getByText(text)).toBeTruthy();
    expect(view.queryByText(/A saved sender is unavailable/)).toBeNull();
    expect(view.queryByRole('button', { name: 'Synthetic Reception' })).toBeNull();
  },
);

it('M6 clears a different legacy sender when removing the last listed Off sender', async () => {
  pluginNavState.off = ['whatsapp'];
  const view = render(PageBody, {
    data: data(
      {},
      { accountId: 'legacy-account', stages: [{ key: 'confirmation', enabled: true }] },
    ),
  });
  await fireEvent.click(view.getByRole('button', { name: 'Remove sender' }));
  await waitFor(() => expect(puts).toEqual([{ channels: [], channel: '', accountId: null }]));
});

it('M6 restores the committed Off sender when removing it fails', async () => {
  pluginNavState.off = ['whatsapp'];
  putStatus = 502;
  const view = render(PageBody, {
    data: data({}, { stages: [{ key: 'confirmation', enabled: true }] }),
  });
  await fireEvent.click(view.getByRole('button', { name: 'Remove sender' }));
  await waitFor(() => expect(puts).toHaveLength(1));
  await waitFor(() => expect(view.getByRole('button', { name: 'Remove sender' })).toBeTruthy());
});

it.each(waSenderFixtures.reminders)(
  'M6 shows the worker warning for a shared reminder fixture with stillSends=$stillSends',
  ({ config, stillSends }) => {
    pluginNavState.off = ['whatsapp'];
    const view = render(PageBody, { data: data({}, config) });
    const warning = view.container.querySelector('[data-plugin-still-sends]');
    expect(warning?.textContent).toContain(
      stillSends ? m.plugin_sender_still_sends({ channel: 'WhatsApp' }) : m.plugin_sender_off(),
    );
    expect(view.queryByRole('button', { name: /Synthetic Reception/ })).toBeNull();
    expect(view.getByRole('button', { name: m.plugin_remove_sender() })).toBeTruthy();
  },
);
