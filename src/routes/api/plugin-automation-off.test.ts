import { beforeEach, expect, it, vi } from 'vitest';
import { runWithBuildChannel } from '$server/gateway-channel';

const h = vi.hoisted(() => ({
  switches: vi.fn(),
  findRule: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  reminder: vi.fn(),
  reminderSave: vi.fn(),
  pulse: vi.fn(),
  pulseSave: vi.fn(),
  door: vi.fn(),
  setFollowUp: vi.fn(),
  updateDoor: vi.fn(),
  catalog: vi.fn(),
  provisionConfig: vi.fn(),
  provisionSave: vi.fn(),
  provisionStart: vi.fn(),
  provisionStatuses: vi.fn(),
  gatewaySwitches: vi.fn(),
}));
const ctx = { tenantId: 'fixture-org', gatewayId: 'addressed-dev', profileId: 'fixture-profile' };
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ctx,
  requireCoreCtx: async () => ctx,
  getServerCtx: async () => ctx,
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/notifications/authority', () => ({
  requireNotificationRuleManager: async () => ctx,
}));
vi.mock('$server/services/plugin-org.service', async (actual) => ({
  ...(await actual<typeof import('$server/services/plugin-org.service')>()),
  resolveOrgPluginState: h.switches,
  listOffPluginIds: h.gatewaySwitches,
}));
vi.mock('$server/services/notif.service', () => ({
  listRules: h.findRule,
  getRule: h.findRule,
  createRule: h.create,
  updateRule: h.update,
  deleteRule: h.remove,
}));
vi.mock('$server/services/reminder-config.service', async (actual) => ({
  ...(await actual<typeof import('$server/services/reminder-config.service')>()),
  getReminderConfig: h.reminder,
  saveReminderConfig: h.reminderSave,
}));
vi.mock('$server/services/pulse.service', () => ({
  getSettings: h.pulse,
  saveSettings: h.pulseSave,
}));
vi.mock('$server/services/doors.service', () => ({
  DOOR_SLUG_RE: /^fixture/,
  getDoor: h.door,
  updateDoor: h.updateDoor,
}));
vi.mock('$server/services/doors-followup.service', async (actual) => ({
  ...(await actual<typeof import('$server/services/doors-followup.service')>()),
  setFollowUp: h.setFollowUp,
}));
vi.mock('$server/services/crm-channels.service', () => ({ getChannelCatalog: h.catalog }));
vi.mock('$server/services/provision.service', () => ({
  PHASES: [{ id: '1' }],
  getProvisionConfig: h.provisionConfig,
  upsertProvisionConfig: h.provisionSave,
  savePhaseStatuses: h.provisionStatuses,
  markProvisionRun: async () => {},
  runSetupPhase: h.provisionStart,
}));

import { PUT as saveReminders } from './scheduling/reminders/config/+server';
import { POST as savePulse } from './pulse/settings/+server';
import { POST as createRule } from './notifications/rules/+server';
import { PATCH as updateRule, DELETE as deleteRule } from './notifications/rules/[id]/+server';
import { PUT as followUp } from './crm/doors/[id]/follow-up/+server';
import { PATCH as door } from './crm/doors/[id]/+server';
import { PUT as provision } from './servers/[id]/provision/config/+server';
import { POST as runProvision } from './servers/[id]/provision/run/+server';

const id = '00000000-0000-4000-8000-100000000001';
const rule = {
  id,
  channel: 'whatsapp',
  name: 'fixture rule',
  enabled: false,
  triggerTable: 'crm_contacts',
  triggerEvent: 'insert',
  template: 'Synthetic text',
};
const sender = { channel: 'whatsapp', accountId: 'fixture-wa' };
const storedFollowUp = {
  enabled: true,
  delayMinutes: 60,
  accountId: sender.accountId,
  template: 'Synthetic text',
};
const reminder = {
  enabled: true,
  stages: [{ key: 'confirmation', enabled: false }],
  channels: [sender],
  channel: 'whatsapp',
  accountId: sender.accountId,
};
const idleWatch = { email: false, calendar: false, whatsapp: false };
const state = (gatewayId: string, off: string[]) => ({ target: { gatewayId }, off });

function send(
  handler: (event: never) => Response | Promise<Response>,
  body: object,
  method = 'PUT',
) {
  const localhost = 'http://127.0.0.1/fixture';
  const request = new Request(localhost, { method, body: JSON.stringify(body) });
  return runWithBuildChannel('dev', () =>
    handler({
      params: { id },
      request,
      route: { id: '/fixture' },
      locals: { user: { id, role: 'admin' }, tenantCtx: ctx },
    } as never),
  );
}

function switches(dev: string[], prd: string[] | null) {
  h.switches.mockImplementation(async (_ctx, opts?: { buildChannel: string }) =>
    opts?.buildChannel === 'prd'
      ? prd === null
        ? { target: null, off: [] }
        : state('prd-holder', prd)
      : state('dev-holder', dev),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  switches(['whatsapp'], []);
  h.gatewaySwitches.mockResolvedValue(['whatsapp']);
  h.findRule.mockResolvedValue(rule);
  h.create.mockResolvedValue(rule);
  h.update.mockResolvedValue(rule);
  h.reminder.mockResolvedValue(reminder);
  h.pulse.mockResolvedValue({ enabled: false, channels: ['whatsapp'], watch: idleWatch });
  h.door.mockResolvedValue({ id, kind: 'form', active: false, followUp: storedFollowUp });
  h.setFollowUp.mockResolvedValue(storedFollowUp);
  h.updateDoor.mockResolvedValue({ id, active: true });
  h.catalog.mockResolvedValue({ accounts: [sender] });
  h.provisionSave.mockResolvedValue('fixture-config');
  h.provisionConfig.mockResolvedValue({
    sshHost: '127.0.0.1',
    enableWhatsapp: true,
    enableTelegram: true,
  });
  h.provisionStart.mockImplementation(
    () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue('| Phase 1\n[Process exited with code 0]');
          controller.close();
        },
      }),
  );
});

it.each([
  ['DEV On, PRD Off', [], ['whatsapp']],
  ['DEV Off, PRD On', ['whatsapp'], []],
  ['missing PRD', [], null],
] as const)(
  'refuses new activation with %s without writing or dispatching',
  async (_name, dev, prd) => {
    switches([...dev], prd && [...prd]);
    for (const [handler, body, method] of [
      [createRule, { ...rule, enabled: true }, 'POST'],
      [updateRule, { enabled: true }, 'PATCH'],
      [saveReminders, { stages: [{ key: 'confirmation', enabled: true }] }, 'PUT'],
      [followUp, { ...storedFollowUp, accountId: 'other-fixture-wa' }, 'PUT'],
      [door, { active: true }, 'PATCH'],
    ] as const) {
      const response = await send(handler, body, method);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: 'plugin_disabled' });
    }
    for (const sideEffect of [
      h.create,
      h.update,
      h.reminderSave,
      h.setFollowUp,
      h.updateDoor,
      h.catalog,
    ])
      expect(sideEffect).not.toHaveBeenCalled();
  },
);

it('checks the current production holder, including an On failover and a subsequent explicit Off row', async () => {
  switches([], []);
  h.switches
    .mockResolvedValueOnce(state('dev-holder', []))
    .mockResolvedValueOnce(state('prd-replacement-on', []));
  expect((await send(createRule, { ...rule, enabled: true }, 'POST')).status).toBe(201);
  h.switches
    .mockResolvedValueOnce(state('dev-holder', []))
    .mockResolvedValueOnce(state('prd-replacement-off', ['whatsapp']));
  expect((await send(createRule, { ...rule, enabled: true }, 'POST')).status).toBe(404);
  expect(h.create).toHaveBeenCalledOnce();
});

it('allows disable, removal and unchanged reminder saves even with no execution gateway', async () => {
  switches(['whatsapp'], null);
  expect((await send(updateRule, { enabled: false }, 'PATCH')).status).toBe(200);
  expect((await send(deleteRule, {}, 'DELETE')).status).toBe(200);
  expect((await send(saveReminders, { personalize: false, channels: [sender] })).status).toBe(200);
  expect((await send(followUp, { ...storedFollowUp, enabled: false })).status).toBe(200);
  expect(h.catalog).not.toHaveBeenCalled();
});

it('detects effective reminder additions, including revealing the legacy sender from an empty list', async () => {
  h.reminder.mockResolvedValue({
    ...reminder,
    channels: [{ channel: 'telegram', accountId: 'fixture-tg' }],
  });
  for (const patch of [{ channels: [] }, { channels: [sender] }]) {
    expect((await send(saveReminders, patch)).status).toBe(404);
  }
  h.reminder.mockResolvedValue({
    ...reminder,
    channels: [],
    channel: 'telegram',
    accountId: 'fixture-tg',
  });
  expect(
    (await send(saveReminders, { channel: 'whatsapp', accountId: sender.accountId })).status,
  ).toBe(404);
  expect(h.reminderSave).not.toHaveBeenCalled();
});

it('refuses only newly armed Pulse watches or channels', async () => {
  expect((await send(savePulse, { enabled: true }, 'POST')).status).toBe(404);
  expect((await send(savePulse, { watch: { ...idleWatch, whatsapp: true } }, 'POST')).status).toBe(
    404,
  );
  h.pulse.mockResolvedValue({ enabled: false, channels: [], watch: idleWatch });
  expect((await send(savePulse, { channels: ['whatsapp'] }, 'POST')).status).toBe(404);
  expect(h.pulseSave).not.toHaveBeenCalled();
  expect((await send(savePulse, { enabled: false, channels: [] }, 'POST')).status).toBe(200);
});

it('refuses an Off provision flag and reports a skipped step in the actual SSE response', async () => {
  h.provisionConfig.mockResolvedValueOnce({ sshHost: '127.0.0.1', enableWhatsapp: false });
  expect((await send(provision, { enableWhatsapp: true })).status).toBe(404);
  expect(h.provisionSave).not.toHaveBeenCalled();
  h.provisionConfig.mockResolvedValue({
    sshHost: '127.0.0.1',
    enableWhatsapp: true,
    enableTelegram: true,
  });
  const stream = await send(runProvision, {}, 'POST');
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  expect(h.provisionStart).toHaveBeenCalledWith(
    expect.objectContaining({ enableWhatsapp: false, enableTelegram: true }),
    undefined,
    expect.any(AbortSignal),
  );
  const payload = await stream.text();
  expect(payload).toContain(
    'event: skipped\ndata: [{"pluginId":"whatsapp","code":"plugin_disabled"}]',
  );
  expect(payload).toContain('event: phase');
  expect(payload).toContain('event: done');
});

it.each([
  ['DEV On, PRD Off', [], ['whatsapp'], 404],
  ['DEV Off, PRD On', ['whatsapp'], [], 404],
  ['missing PRD', [], null, 404],
  ['both On', [], [], 200],
] as const)(
  'N1 checks sender selection in a disabled configuration with %s',
  async (_name, dev, prd, status) => {
    switches([...dev], prd && [...prd]);
    h.findRule.mockResolvedValue({ ...rule, channel: 'telegram', accountId: null });
    h.reminder.mockResolvedValue({
      ...reminder,
      enabled: false,
      channels: [],
      channel: '',
      accountId: null,
    });
    const stopped = { ...storedFollowUp, enabled: false };
    h.door.mockResolvedValue({ id, kind: 'form', active: false, followUp: stopped });
    const replacement = { ...stopped, accountId: 'fixture-other-wa' };
    h.setFollowUp.mockResolvedValue(replacement);
    for (const [label, handler, body, method, mutation] of [
      ['rule move', updateRule, { channel: 'whatsapp' }, 'PATCH', h.update],
      ['reminder addition', saveReminders, { channels: [sender] }, 'PUT', h.reminderSave],
      [
        'legacy reminder swap',
        saveReminders,
        { channel: 'whatsapp', accountId: sender.accountId },
        'PUT',
        h.reminderSave,
      ],
      ['follow-up selection', followUp, replacement, 'PUT', h.setFollowUp],
    ] as const) {
      mutation.mockClear();
      const response = await send(handler, body, method);
      expect.soft(response.status, label).toBe(status);
      if (status === 404) {
        expect.soft(await response.json(), label).toEqual({ code: 'plugin_disabled' });
        expect.soft(mutation, label).not.toHaveBeenCalled();
      } else {
        expect.soft(mutation, label).toHaveBeenCalledOnce();
      }
    }
  },
);

it.each([
  ['request Off', ['whatsapp'], [], 404],
  ['PRD Off', [], ['whatsapp'], 404],
  ['missing PRD', [], null, 404],
  ['both On', [], [], 200],
] as const)(
  'R3 admits every effective sender change on an enabled rule with %s',
  async (_name, dev, prd, status) => {
    switches([...dev], prd && [...prd]);
    for (const accountId of [null, '', 'fixture-other-wa']) {
      h.findRule.mockResolvedValue({ ...rule, enabled: true, accountId: sender.accountId });
      h.update.mockClear();
      const response = await send(updateRule, { accountId }, 'PATCH');
      expect.soft(response.status, 'sender ' + String(accountId)).toBe(status);
      if (status === 404) {
        expect.soft(await response.json()).toEqual({ code: 'plugin_disabled' });
        expect.soft(h.update).not.toHaveBeenCalled();
      } else {
        expect.soft(h.update).toHaveBeenCalledOnce();
      }
    }
  },
);

it('R3 keeps harmless active saves and atomic disable-and-clear independent of admission', async () => {
  h.switches.mockRejectedValue(new Error('admission must not run'));
  for (const [accountId, body] of [
    ['fixture-wa', { name: 'Edited name' }],
    ['fixture-wa', { enabled: true, accountId: 'fixture-wa' }],
    [null, { accountId: '' }],
    ['', { accountId: null }],
    ['fixture-wa', { enabled: false, accountId: null }],
    ['fixture-wa', { enabled: false, accountId: '' }],
    ['fixture-wa', { enabled: false, channel: 'telegram', accountId: 'fixture-tg' }],
  ] as const) {
    h.findRule.mockResolvedValue({ ...rule, enabled: true, accountId });
    h.update.mockClear();
    expect((await send(updateRule, body, 'PATCH')).status).toBe(200);
    expect(h.update).toHaveBeenCalledOnce();
  }
  expect(h.switches).not.toHaveBeenCalled();
});

it.each([
  ['request Off', ['whatsapp'], [], 404],
  ['PRD Off', [], ['whatsapp'], 404],
  ['missing PRD', [], null, 404],
  ['both On', [], [], 200],
] as const)(
  'R4 admits effective sender selections in the unchecked edit form with %s',
  async (_name, dev, prd, status) => {
    switches([...dev], prd && [...prd]);
    for (const [channel, previousAccount, nextAccount] of [
      ['telegram', 'fixture-tg', sender.accountId],
      ['telegram', 'fixture-tg', null],
      ['telegram', 'fixture-tg', ''],
      ['whatsapp', sender.accountId, 'fixture-other-wa'],
      ['whatsapp', sender.accountId, null],
      ['whatsapp', sender.accountId, ''],
      ['whatsapp', null, sender.accountId],
    ] as const) {
      h.findRule.mockResolvedValue({ ...rule, channel, accountId: previousAccount });
      h.update.mockClear();
      // Settings/Notifications always serializes the unchecked checkbox and
      // the selected channel/account, even when enabled was already false.
      const payload = {
        ...rule,
        name: 'Edited disabled rule',
        channel: 'whatsapp',
        accountId: nextAccount,
        condition: [],
        recipients: [],
      };
      const response = await send(updateRule, payload, 'PATCH');
      const label = `${channel}/${previousAccount} to whatsapp/${nextAccount}`;
      expect.soft(response.status, label).toBe(status);
      if (status === 404) {
        expect.soft(await response.json(), label).toEqual({ code: 'plugin_disabled' });
        expect.soft(h.update, label).not.toHaveBeenCalled();
      } else {
        expect.soft(h.update, label).toHaveBeenCalledOnce();
      }
    }
  },
);

it('R4 leaves unchanged disabled forms, unrelated edits and actual stops independent of admission', async () => {
  h.switches.mockRejectedValue(new Error('admission must not run'));
  for (const [enabled, accountId, patch] of [
    [false, sender.accountId, { ...rule, accountId: sender.accountId }],
    [false, null, { ...rule, accountId: '' }],
    [false, '', { ...rule, accountId: null }],
    [false, sender.accountId, { enabled: false, name: 'Only a name edit' }],
    [true, sender.accountId, { enabled: false, accountId: null }],
    [true, sender.accountId, { enabled: false, accountId: '' }],
  ] as const) {
    h.findRule.mockResolvedValue({ ...rule, enabled, accountId });
    h.update.mockClear();
    expect((await send(updateRule, patch, 'PATCH')).status).toBe(200);
    expect(h.update).toHaveBeenCalledOnce();
  }
  expect(h.switches).not.toHaveBeenCalled();
});

it('R4 permits Telegram selection when only WhatsApp is Off and unmapped email without a PRD target', async () => {
  switches(['whatsapp'], ['whatsapp']);
  h.findRule.mockResolvedValue({ ...rule, channel: 'whatsapp', accountId: sender.accountId });
  expect(
    (
      await send(
        updateRule,
        { enabled: false, channel: 'telegram', accountId: 'fixture-tg' },
        'PATCH',
      )
    ).status,
  ).toBe(200);
  switches(['whatsapp'], null);
  expect(
    (await send(updateRule, { enabled: false, channel: 'email', accountId: null }, 'PATCH')).status,
  ).toBe(200);
  expect(h.update).toHaveBeenCalledTimes(2);
});

it.each([
  ['PRD Off', ['whatsapp']],
  ['missing PRD', null],
] as const)(
  'M1 allows an atomically disabled rule and door sender plus removal under %s',
  async (label, prd) => {
    switches([], prd && [...prd]);
    h.findRule.mockResolvedValue({ ...rule, enabled: true, accountId: sender.accountId });
    const ruleStop = await send(updateRule, { enabled: false, accountId: null }, 'PATCH');
    expect(ruleStop.status, 'mixed rule stop ' + label).toBe(200);
    expect(h.update).toHaveBeenCalledWith(
      ctx,
      id,
      expect.objectContaining({ enabled: false, accountId: null }),
      expect.anything(),
    );
    expect(h.switches).not.toHaveBeenCalled();
    const doorStop = { ...storedFollowUp, enabled: false, accountId: '' };
    h.setFollowUp.mockResolvedValue(doorStop);
    const response = await send(followUp, doorStop);
    expect(response.status, 'mixed door stop ' + label).toBe(200);
    expect(h.setFollowUp).toHaveBeenCalledWith(ctx, id, doorStop);
    expect(h.switches.mock.calls.filter(([, options]) => options?.buildChannel === 'prd')).toEqual(
      [],
    );
    h.switches.mockClear();
    expect(
      (
        await send(saveReminders, {
          enabled: false,
          stages: [{ key: 'confirmation', enabled: true }],
        })
      ).status,
      'disable with stage change ' + label,
    ).toBe(200);
    expect(
      (await send(saveReminders, { enabled: false, channels: [], channel: '', accountId: null }))
        .status,
    ).toBe(200);
    expect(h.reminderSave).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ enabled: false, channels: [], channel: '', accountId: null }),
      expect.anything(),
    );
    expect(h.switches).not.toHaveBeenCalled();
    expect(h.catalog).not.toHaveBeenCalled();
  },
);

it('M1 acknowledges an already committed door stop when switch projection fails', async () => {
  h.switches.mockRejectedValue(new Error('synthetic switch read outage'));
  h.setFollowUp.mockResolvedValue({ ...storedFollowUp, enabled: false });
  const response = await send(followUp, { enabled: false });
  expect(response.status).toBe(200);
  expect(h.setFollowUp).toHaveBeenCalledOnce();
  expect(await response.json()).toMatchObject({
    pluginOffFollowUp: { enabled: false, stillSends: false },
  });
});

it('M2 allows a stored true Off provision flag in an unrelated save', async () => {
  const response = await send(provision, { enableWhatsapp: true, enableTelegram: false });
  expect(response.status).toBe(200);
  expect(h.provisionSave).toHaveBeenCalledWith(
    ctx,
    id,
    expect.objectContaining({ enableTelegram: false }),
  );
});

it.each([
  ['PRD Off', ['whatsapp']],
  ['missing PRD', null],
] as const)('M1 reminder disable wins over a stage change under %s', async (_label, prd) => {
  switches([], prd && [...prd]);
  const resp = await send(saveReminders, {
    enabled: false,
    stages: [{ key: 'confirmation', enabled: true }],
  });
  expect(resp.status).toBe(200);
  expect(h.reminderSave).toHaveBeenCalledOnce();
  expect(h.switches).not.toHaveBeenCalled();
});
