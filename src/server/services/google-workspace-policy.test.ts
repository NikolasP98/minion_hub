import { beforeEach, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  vault: vi.fn(),
  corpusAuth: vi.fn(),
  opens: vi.fn(),
  ledger: vi.fn(),
}));
vi.mock('$env/dynamic/private', () => ({ env: fakes.env }));
vi.mock('$server/services/supabase-credential', () => ({
  getGoogleCredentialFromSupabase: fakes.vault,
}));
vi.mock('$server/services/identity.service', () => ({
  getGoogleCredential: fakes.vault,
  syncGoogleIdentityFromAccount: fakes.vault,
}));
vi.mock('$server/services/email-ledger.service', () => ({
  listEntries: fakes.ledger,
  getRetentionDays: fakes.ledger,
  setRetentionDays: fakes.ledger,
  recordEntry: fakes.ledger,
}));
vi.mock('$server/services/email-opens.service', () => ({ markOpened: fakes.opens }));
vi.mock('../../routes/api/gateway/_shared/action-auth', () => ({
  requireAssistantCapability: fakes.corpusAuth,
}));
import { GET as adc } from '../../routes/api/gateway/google-adc/+server';
import { GET as identities } from '../../routes/api/gateway/google-identities/+server';
import { POST as mirror } from '../../routes/api/users/[id]/identities/sync-google/+server';
import { load as gmail } from '../../routes/(app)/channels/gmail/+page.server';
import { POST as opens } from '../../routes/api/email-opens/+server';
import { POST as gatewayLedger } from '../../routes/api/gateway/email-ledger/+server';
import { GET as queryLedger } from '../../routes/api/gateway/query/email-ledger/+server';
import {
  GET as settings,
  PUT as setSettings,
} from '../../routes/api/email-ledger/settings/+server';
import { effectiveWorkspace } from '$lib/services/workspace-availability';
import { googleWorkspaceAvailability } from './google-workspace-policy';

beforeEach(() => {
  vi.clearAllMocks();
  delete fakes.env.GOOGLE_CALENDAR_ENABLED;
  delete fakes.env.GOOGLE_GMAIL_ENABLED;
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  'composes requests independently with a synthetic backend (%s, %s), with no such backend in runtime',
  (calendar, gmail) => {
    const flags = {
      GOOGLE_CALENDAR_ENABLED: String(calendar),
      GOOGLE_GMAIL_ENABLED: String(gmail),
    };
    Object.assign(fakes.env, flags);
    expect(effectiveWorkspace(flags, { calendar: true, gmail: true })).toEqual({ calendar, gmail });
    expect(googleWorkspaceAvailability()).toEqual({ calendar: false, gmail: false });
  },
);

it('denies the old broker contract, Gmail direct entry and ledger before work', async () => {
  Object.assign(fakes.env, { GOOGLE_CALENDAR_ENABLED: 'true', GOOGLE_GMAIL_ENABLED: 'true' });
  const request = new Request('https://hub.test/', { method: 'POST', body: 'synthetic' });
  const fixture = {
    locals: { user: { id: 'fixture' }, tenantCtx: { tenantId: 'tenant' } },
    url: new URL('https://hub.test/api/gateway/google-adc?userId=fixture'),
    request,
  } as never;
  for (const route of [adc, identities, mirror]) {
    const res = await route(fixture);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(await res.json())).not.toMatch(/refresh_token|client_secret/i);
  }
  expect(() => gmail(fixture)).toThrow(expect.objectContaining({ status: 503 }));
  for (const route of [opens, gatewayLedger, queryLedger, settings, setSettings]) {
    await expect(route(fixture)).rejects.toMatchObject({ status: 503 });
  }
  expect(request.bodyUsed).toBe(false);
  for (const call of [fakes.vault, fakes.corpusAuth, fakes.opens, fakes.ledger])
    expect(call).not.toHaveBeenCalled();
});
