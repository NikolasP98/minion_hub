import { beforeEach, expect, it, vi } from 'vitest';
import { runWithBuildChannel } from '$server/gateway-channel';
import { channelActionWithNoOrg, pluginDisabledResponse } from '$lib/server/plugin-route-access';

const f = vi.hoisted(() => ({
  mutation: vi.fn(),
  publish: vi.fn(),
  dispatch: vi.fn(),
  claim: vi.fn(),
  rule: vi.fn(),
  reminder: vi.fn(),
  followUp: vi.fn(),
  pulse: vi.fn(),
}));
const org = { tenantId: 'fixture-org', gatewayId: 'fixture-dev', profileId: 'fixture-user' };
const gateway = { gatewayId: org.gatewayId, serverId: 'fixture-server', call: f.dispatch };
const channel = {
  type: 'whatsapp',
  id: 'fixture-channel',
  label: 'Synthetic',
  accountId: 'fixture-wa',
};

vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => org,
  requireCoreCtx: async () => org,
  getServerCtx: async () => org,
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/notifications/authority', () => ({
  requireNotificationRuleManager: async () => org,
}));
vi.mock('$server/services/plugin-org.service', async (original) => ({
  ...(await original<typeof import('$server/services/plugin-org.service')>()),
  resolveOrgPluginState: async () => ({ target: gateway, off: ['whatsapp', 'telegram'] }),
  listOffPluginIds: async () => ['whatsapp', 'telegram'],
  isPluginDisabledForOrg: async () => true,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_scope: object, operation: (tx: object) => unknown) =>
    operation({
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [{ disabled: true }] }) }),
      }),
      execute: f.mutation,
      insert: f.mutation,
      update: f.mutation,
      delete: f.mutation,
    }),
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  gatewayCall: f.dispatch,
  gatewayCallToInstance: f.dispatch,
  findOrgGatewayRpc: async () => gateway,
  resolveOrgGatewayRpc: async () => gateway,
}));
vi.mock('$server/services/messages.service', () => ({ insertMessages: f.mutation }));
vi.mock('$server/services/whatsapp-send-ledger', () => ({
  claimPageSend: f.mutation,
  finalizePageSend: f.mutation,
}));
vi.mock('$server/services/crm-channels.service', () => ({
  getChannelCatalog: f.dispatch,
  usableWhatsAppAccounts: f.dispatch,
}));
vi.mock('$server/services/crm-contacts.service', () => ({
  addCrmAccount: f.mutation,
  updateCrmAccount: f.mutation,
}));
vi.mock('$server/services/channel.service', () => ({
  getChannel: async () => channel,
  createChannel: f.mutation,
  updateChannel: f.mutation,
  isValidChannelType: () => true,
  isValidChannelStatus: () => true,
}));
vi.mock('$server/services/channel-publish.service', () => ({
  publishChannel: f.publish,
  signalChannelChange: f.publish,
}));
vi.mock('$server/services/org-config-sync.service', () => ({
  ensureGatewayWhatsappAccountSafe: f.dispatch,
}));
vi.mock('$server/services/whatsapp-dev-copy.service', async (original) => ({
  ...(await original<typeof import('$server/services/whatsapp-dev-copy.service')>()),
  issueDevCopySend: f.mutation,
}));
vi.mock('$server/services/identity.service', () => ({ attachIdentity: f.mutation }));
vi.mock('$server/supabase', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const filters = new Map<string, string>();
      const query = {
        eq: (key: string, value: string) => {
          filters.set(key, value);
          return query;
        },
        maybeSingle: async () => ({
          data:
            table === 'profiles' && filters.get('id') === id
              ? { id }
              : table === 'pending_channel_claims' &&
                  filters.get('id') === id &&
                  filters.get('user_id') === id
                ? f.claim()
                : null,
        }),
      };
      return { select: () => query, insert: f.mutation, update: f.mutation, delete: f.mutation };
    },
  }),
}));
vi.mock('$server/identity/channel-claim.service', async (original) => ({
  ...(await original<typeof import('$server/identity/channel-claim.service')>()),
  requestOtpClaim: f.mutation,
  verifyOtpClaim: f.mutation,
  attachChannelIdentitySupabase: f.mutation,
  startTelegramDeepLink: f.mutation,
  resolveTelegramDeepLink: f.mutation,
}));
vi.mock('$server/services/notif.service', () => ({
  getRule: f.rule,
  createRule: f.mutation,
  updateRule: f.mutation,
}));
vi.mock('$server/services/doors.service', () => ({
  DOOR_SLUG_RE: /^fixture/,
  getDoor: f.followUp,
  updateDoor: f.mutation,
}));
vi.mock('$server/services/doors-followup.service', async (original) => ({
  ...(await original<typeof import('$server/services/doors-followup.service')>()),
  setFollowUp: f.mutation,
}));
vi.mock('$server/services/reminder-config.service', async (original) => ({
  ...(await original<typeof import('$server/services/reminder-config.service')>()),
  getReminderConfig: f.reminder,
  saveReminderConfig: f.mutation,
}));
vi.mock('$server/services/pulse.service', () => ({
  getSettings: f.pulse,
  saveSettings: f.mutation,
}));
vi.mock('$server/services/provision.service', () => ({
  getProvisionConfig: async () => null,
  upsertProvisionConfig: f.mutation,
}));

import { POST as crmSend } from './crm/contacts/[id]/message/+server';
import { POST as send } from './messages/send/+server';
import { POST as devCopy } from './servers/[id]/channels/whatsapp-dev-copies/+server';
import { POST as addAccount, PATCH as editAccount } from './crm/accounts/+server';
import { POST as createChannel } from './servers/[id]/channels/+server';
import { PUT as editChannel } from './servers/[id]/channels/[channelId]/+server';
import { POST as qr } from './servers/[id]/channels/[channelId]/qr/+server';
import { POST as attachIdentity } from './users/[id]/identities/+server';
import { POST as requestOtp } from './users/[id]/identities/verify-request/+server';
import { POST as confirmOtp } from './users/[id]/identities/verify-confirm/+server';
import { POST as startTelegram } from './users/[id]/identities/telegram/start/+server';
import { GET as pollClaim } from './users/[id]/identities/claim/[requestId]/+server';
import { POST as createRule } from './notifications/rules/+server';
import { PATCH as editRule } from './notifications/rules/[id]/+server';
import { PUT as editFollowUp } from './crm/doors/[id]/follow-up/+server';
import { PATCH as editDoor } from './crm/doors/[id]/+server';
import { PUT as editReminders } from './scheduling/reminders/config/+server';
import { POST as editPulse } from './pulse/settings/+server';
import { PUT as provision } from './servers/[id]/provision/config/+server';

const id = '00000000-0000-4000-8000-000000000001';
const server = '/api/servers/fixture-server';
const channelPath = server + '/channels/fixture-channel';
const identity = '/api/users/' + id + '/identities';
const door = '/api/crm/doors/' + id;
const rules = '/api/notifications/rules';
const reminders = '/api/scheduling/reminders/config';
const pulse = '/api/pulse/settings';
const wa = { channel: 'whatsapp', accountId: 'fixture-wa' };
const telegram = { channel: 'telegram', accountId: 'fixture-tg' };
const followUp = {
  enabled: true,
  delayMinutes: 30,
  accountId: wa.accountId,
  template: 'Synthetic',
};
const chatId = '12025550101@s.whatsapp.net';
const text = 'Synthetic';
const reply = { channel: 'whatsapp', text, clientId: id };
const watch = { email: false, whatsapp: false, calendar: false };
const otp = { channel: 'whatsapp', channelUserId: '12025550101' };

function ownedClaim(
  channel: 'whatsapp' | 'telegram',
  state: 'pending' | 'expired' | 'consumed' | 'done',
) {
  f.claim.mockReturnValue({
    id,
    user_id: id,
    channel,
    channel_user_id: channel === 'whatsapp' ? otp.channelUserId : '99101',
    method: channel === 'whatsapp' ? 'otp' : 'deeplink',
    attempts: 1,
    start_token: 'synthetic-token',
    expires_at: new Date(Date.now() + (state === 'expired' ? -60_000 : 60_000)).toISOString(),
    consumed_at: state === 'consumed' || state === 'done' ? new Date().toISOString() : null,
  });
}

type Refusal = [
  name: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  path: string,
  handler: (event: never) => Response | Promise<Response>,
  body?: object,
  arrange?: () => void,
];
const rows: readonly Refusal[] = [
  ['CRM send', 'POST', '/api/crm/contacts/' + id + '/message', crmSend, reply],
  ['dock send', 'POST', '/api/messages/send', send, { ...reply, chatId }],
  [
    'native send',
    'POST',
    '/api/messages/send',
    send,
    { ...reply, chatId, accountId: wa.accountId, gatewayId: org.gatewayId, buildChannel: 'dev' },
  ],
  [
    'Dev Copy send before permit issuance',
    'POST',
    server + '/channels/whatsapp-dev-copies',
    devCopy,
    { action: 'send', accountId: 'dev-copy-' + id, to: otp.channelUserId, text },
  ],
  ['CRM add', 'POST', '/api/crm/accounts', addAccount, wa],
  ['CRM resume', 'PATCH', '/api/crm/accounts', editAccount, { ...wa, paused: false }],
  [
    'server channel create',
    'POST',
    server + '/channels',
    createChannel,
    { type: 'whatsapp', label: text },
  ],
  ['server channel enable', 'PUT', channelPath, editChannel, { enabled: true }],
  ['server channel activate', 'PUT', channelPath, editChannel, { status: 'active' }],
  ['server channel pairing status', 'PUT', channelPath, editChannel, { status: 'pairing' }],
  [
    'server channel persist pairing',
    'PUT',
    channelPath,
    editChannel,
    { accountId: otp.channelUserId },
  ],
  ['server channel launch pairing', 'POST', channelPath + '/qr', qr, {}],
  ['manual link', 'POST', identity, attachIdentity, otp],
  ['WhatsApp OTP request', 'POST', identity + '/verify-request', requestOtp, otp],
  [
    'Telegram OTP before channel-specific 400',
    'POST',
    identity + '/verify-request',
    requestOtp,
    { channel: 'telegram', channelUserId: '99101' },
  ],
  ...(['pending', 'expired', 'consumed'] as const).map((state): Refusal => [
    'WhatsApp OTP ' + state,
    'POST',
    identity + '/verify-confirm',
    confirmOtp,
    { requestId: id, code: '010101' },
    () => ownedClaim('whatsapp', state),
  ]),
  ['Telegram deeplink start', 'POST', identity + '/telegram/start', startTelegram, {}],
  ...(['pending', 'expired', 'done'] as const).map((state): Refusal => [
    'Telegram poll ' + state,
    'GET',
    identity + '/claim/' + id,
    pollClaim,
    undefined,
    () => ownedClaim('telegram', state),
  ]),
  [
    'create armed rule',
    'POST',
    rules,
    createRule,
    {
      ...wa,
      name: text,
      enabled: true,
      triggerEvent: 'insert',
      triggerTable: 'crm_contacts',
      template: text,
    },
  ],
  ['enable rule', 'PATCH', rules + '/' + id, editRule, { enabled: true }],
  [
    'move rule onto Off',
    'PATCH',
    rules + '/' + id,
    editRule,
    wa,
    () => {
      f.rule.mockResolvedValue({ ...telegram, enabled: true });
    },
  ],
  [
    'enable door follow-up',
    'PUT',
    door + '/follow-up',
    editFollowUp,
    followUp,
    () => {
      f.followUp.mockResolvedValue({
        id,
        kind: 'form',
        active: true,
        followUp: { ...followUp, enabled: false },
      });
    },
  ],
  [
    'swap door follow-up account',
    'PUT',
    door + '/follow-up',
    editFollowUp,
    { ...followUp, accountId: 'fixture-wa-new' },
  ],
  ['activate door with an armed follow-up', 'PATCH', door, editDoor, { active: true }],
  [
    'enable reminders config',
    'PUT',
    reminders,
    editReminders,
    { enabled: true },
    () => {
      f.reminder.mockResolvedValue({
        ...wa,
        enabled: false,
        channels: [wa],
        stages: [{ key: 'confirmation' }],
      });
    },
  ],
  [
    'enable a reminders stage',
    'PUT',
    reminders,
    editReminders,
    { stages: [{ key: 'confirmation' }, { key: '24h' }] },
  ],
  [
    'add a reminders sender',
    'PUT',
    reminders,
    editReminders,
    { channels: [wa, { ...wa, accountId: 'fixture-wa-new' }] },
  ],
  [
    'swap a reminders sender',
    'PUT',
    reminders,
    editReminders,
    { channels: [{ ...wa, accountId: 'fixture-wa-new' }] },
  ],
  [
    'swap legacy reminders sender',
    'PUT',
    reminders,
    editReminders,
    { ...wa, accountId: 'fixture-wa-new' },
    () => {
      f.reminder.mockResolvedValue({
        ...wa,
        enabled: true,
        channels: [],
        stages: [{ key: 'confirmation' }],
      });
    },
  ],
  ['add Pulse channel', 'POST', pulse, editPulse, { channels: ['whatsapp'] }],
  ['enable Pulse watch', 'POST', pulse, editPulse, { watch: { ...watch, whatsapp: true } }],
  [
    'enable Pulse with stored channel',
    'POST',
    pulse,
    editPulse,
    { enabled: true },
    () => {
      f.pulse.mockResolvedValue({ enabled: false, channels: ['whatsapp'], watch });
    },
  ],
  [
    'enable provision flag',
    'PUT',
    server + '/provision/config',
    provision,
    { enableWhatsapp: true },
  ],
];

beforeEach(() => {
  vi.resetAllMocks();
  f.rule.mockResolvedValue({ ...wa, enabled: false });
  f.followUp.mockResolvedValue({ id, kind: 'form', active: false, followUp });
  f.reminder.mockResolvedValue({
    ...wa,
    enabled: true,
    stages: [{ key: 'confirmation' }],
    channels: [wa],
  });
  f.pulse.mockResolvedValue({ enabled: false, channels: [], watch });
});

it.each(rows)(
  'T015 %s gives the contract refusal before side effects',
  async (_name, method, path, handler, body, arrange) => {
    arrange?.();
    const user = { id, supabaseId: id, role: 'admin' };
    const request = new Request('http://127.0.0.1' + path, {
      method,
      ...(body && { body: JSON.stringify(body) }),
    });
    const response = await runWithBuildChannel('dev', () =>
      handler({
        request,
        params: { id, requestId: id, channelId: channel.id },
        locals: { user, tenantCtx: org, authSessionId: 'fixture-session', buildChannel: 'dev' },
      } as never),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'plugin_disabled' });

    // The request hook uses this same predicate and response for a signed-in viewer
    // with no active org, before entering the route. Lease resolution may bookkeep.
    expect(channelActionWithNoOrg({ user } as App.Locals, path, method)).toBe(true);
    expect(channelActionWithNoOrg({} as App.Locals, path, method)).toBe(false);
    const noOrg = pluginDisabledResponse();
    expect(noOrg.status).toBe(404);
    expect(await noOrg.json()).toEqual({ code: 'plugin_disabled' });
    expect(f.mutation).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  },
);
