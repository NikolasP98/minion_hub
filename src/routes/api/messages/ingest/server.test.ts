import { beforeEach, describe, expect, it, vi } from 'vitest';

const insertMessagesDetailed = vi.fn();
const applyRoutingPatches = vi.fn();
const bustMessageCaches = vi.fn();
const bustCrmList = vi.fn();
const advanceBrainCorpusJobNow = vi.fn();
const waitUntil = vi.fn();
const handleInboundForReminders = vi.fn();
const withWhatsAppS1IngressScope = vi.fn();
const acceptWhatsAppS1Capture = vi.fn();

vi.mock('$server/services/messages.service', () => ({
  insertMessagesDetailed,
  applyRoutingPatches,
  bustMessageCaches,
}));
vi.mock('$server/services/brain-corpus-jobs.service', () => ({ advanceBrainCorpusJobNow }));
vi.mock('$server/services/crm-contacts.service', () => ({ bustCrmList }));
vi.mock('@vercel/functions', () => ({ waitUntil }));
const CTX = { db: {}, tenantId: 'org-1' };
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => CTX }));
vi.mock('$server/services/reminder-reply-trigger.service', () => ({ handleInboundForReminders }));
vi.mock('$server/services/whatsapp-s1-ingress-scope', () => ({ withWhatsAppS1IngressScope }));
vi.mock('$server/services/whatsapp-s1-capture', () => ({ acceptWhatsAppS1Capture }));
const custodyLedgerFence = vi.fn();
vi.mock('$server/services/custody-ledger-fence', () => ({ custodyLedgerFence }));
const admitRows = vi.fn();
const admitPatches = vi.fn();
const noFence = { refusedRowIds: () => [], refusedPatchIds: () => [] };

const { POST } = await import('./+server');

beforeEach(() => {
  vi.clearAllMocks();
  insertMessagesDetailed.mockResolvedValue({
    accepted: 1,
    acceptedClientIds: ['client-1'],
    brainJobId: 'brain-job-1',
  });
  applyRoutingPatches.mockResolvedValue(undefined);
  advanceBrainCorpusJobNow.mockResolvedValue(undefined);
  handleInboundForReminders.mockResolvedValue(undefined);
  delete process.env.VERCEL;
  custodyLedgerFence.mockReturnValue(noFence);
  withWhatsAppS1IngressScope.mockResolvedValue(null);
});

describe('POST /api/messages/ingest', () => {
  it('returns exact row and patch client acknowledgements', async () => {
    const rows = [{ clientId: 'client-1' }];
    const patches = [{ clientId: 'patch-1', agentId: 'agent-1', sessionKey: 'session-1' }];
    const response = (await POST!({
      locals: {
        tenantCtx: { tenantId: 'org-1' },
        serverId: 'gateway-1',
      },
      request: new Request('http://localhost/api/messages/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rows, patches }),
      }),
    } as never)) as Response;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      accepted: 1,
      acceptedClientIds: ['client-1'],
      patched: 1,
      patchedClientIds: ['patch-1'],
    });
    expect(insertMessagesDetailed).toHaveBeenCalledWith('org-1', 'gateway-1', rows, undefined);
    expect(applyRoutingPatches).toHaveBeenCalledWith('org-1', patches, undefined);
    expect(advanceBrainCorpusJobNow).not.toHaveBeenCalled();
  });

  it('keeps the ordinary acknowledgement and write separate from an S1 extension', async () => {
    const rows = [{ clientId: 'client-1', messageId: 'ordinary-provider-id' }];
    const patches = [{ clientId: 'patch-1' }];
    const response = (await POST!({
      locals: {
        tenantCtx: { tenantId: 'org-1' },
        serverId: 'gateway-1',
      },
      request: new Request('http://localhost/api/messages/ingest', {
        method: 'POST',
        body: JSON.stringify({
          rows,
          patches,
          s1: {
            version: 1,
            capture: [{ operationId: 'capture-operation', messageId: 'ordinary-provider-id' }],
            mapping: [{ operationId: 'mapping-operation', messageId: 'ordinary-provider-id' }],
          },
        }),
      }),
    } as never)) as Response;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      accepted: 1,
      acceptedClientIds: ['client-1'],
      patched: 1,
      patchedClientIds: ['patch-1'],
    });
    expect(insertMessagesDetailed).toHaveBeenCalledExactlyOnceWith(
      'org-1',
      'gateway-1',
      rows,
      undefined,
    );
    expect(applyRoutingPatches).toHaveBeenCalledExactlyOnceWith('org-1', patches, undefined);
  });

  describe('scoped WhatsApp S1 transport', () => {
    const scope = {
      orgId: '00000203-0000-4000-8000-000000000001',
      gatewayId: '00000203-0000-4000-8000-000000000002',
      bindingId: '00000203-0000-4000-8000-000000000003',
      attemptRevision: '1',
      accountId: 'fixture-wa-account',
    };
    const capture = {
      operationId: 'capture-one',
      messageId: 'provider-one',
      clientId: 'ordinary-client-key',
      chatId: '+19995550101',
      senderId: '+19995550101',
      senderName: null,
      content: 'Synthetic message',
      occurredAt: null,
    };
    const fixtureBody = { s1: { version: 1, scope, capture: [capture] } };
    const postS1 = (body: unknown) =>
      POST!({
        locals: {},
        request: new Request('http://localhost/api/messages/ingest', {
          method: 'POST',
          headers: {
            authorization: 'Bearer fixture-only-credential-not-live',
            'x-minion-ledger-protocol': 'whatsapp-s1',
          },
          body: JSON.stringify(body),
        }),
      } as never) as Promise<Response>;

    it('returns exact scoped receipts independently of the ordinary writer', async () => {
      const receipt = {
        ...scope,
        version: 1,
        channel: 'whatsapp',
        kind: 'capture',
        operationId: capture.operationId,
        messageId: capture.messageId,
        result: 'stored',
      };
      const transaction = {};
      const boundScope = { ...scope, admitNew: true, memberMode: false, legacyGatewayId: null };
      withWhatsAppS1IngressScope.mockImplementation(async (_credential, _expected, callback) =>
        callback(transaction, boundScope),
      );
      acceptWhatsAppS1Capture.mockResolvedValue(receipt);

      const response = await postS1(fixtureBody);

      expect(await response.json()).toEqual({ ok: true, s1Receipts: [receipt] });
      expect(withWhatsAppS1IngressScope).toHaveBeenCalledExactlyOnceWith(
        'fixture-only-credential-not-live',
        scope,
        expect.any(Function),
        process.env.VERCEL_GIT_COMMIT_SHA,
      );
      expect(acceptWhatsAppS1Capture).toHaveBeenCalledExactlyOnceWith(
        transaction,
        boundScope,
        capture,
      );
      expect(insertMessagesDetailed).not.toHaveBeenCalled();
      expect(applyRoutingPatches).not.toHaveBeenCalled();
      expect(handleInboundForReminders).not.toHaveBeenCalled();
      expect(advanceBrainCorpusJobNow).not.toHaveBeenCalled();
    });

    it('refuses an unbound S1 caller and an envelope containing ordinary writes', async () => {
      await expect(postS1(fixtureBody)).rejects.toMatchObject({ status: 401 });
      await expect(
        postS1({ ...fixtureBody, rows: [{ clientId: 'ordinary-client-key' }] }),
      ).rejects.toMatchObject({ status: 400 });
      expect(acceptWhatsAppS1Capture).not.toHaveBeenCalled();
      expect(insertMessagesDetailed).not.toHaveBeenCalled();
      expect(applyRoutingPatches).not.toHaveBeenCalled();
    });
  });

  it('rejects a session-only caller (tenantCtx without serverId) with 401', async () => {
    await expect(
      POST!({
        locals: { tenantCtx: { tenantId: 'org-1' } },
        request: new Request('http://localhost/api/messages/ingest', {
          method: 'POST',
          body: JSON.stringify({ rows: [{ clientId: 'c' }], patches: [{ clientId: 'p' }] }),
        }),
      } as never),
    ).rejects.toMatchObject({ status: 401 });
    expect(insertMessagesDetailed).not.toHaveBeenCalled();
    expect(applyRoutingPatches).not.toHaveBeenCalled();
  });

  it('starts queued brain work through Vercel waitUntil without awaiting it', async () => {
    process.env.VERCEL = '1';
    const response = (await POST!({
      locals: { tenantCtx: { tenantId: 'org-1' }, serverId: 'gateway-1' },
      request: new Request('http://localhost/api/messages/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rows: [{ clientId: 'client-1' }] }),
      }),
    } as never)) as Response;

    expect(response.status).toBe(200);
    expect(advanceBrainCorpusJobNow).toHaveBeenCalledWith('brain-job-1');
    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));
  });

  describe('reply-driven reminder scan (spec 139)', () => {
    const inbound = (over: Record<string, unknown> = {}) => ({
      clientId: 'client-1',
      direction: 'inbound',
      channel: 'whatsapp',
      isGroup: false,
      senderId: '51999000111@s.whatsapp.net',
      ...over,
    });
    const post = (rows: unknown[]) =>
      POST!({
        locals: { tenantCtx: { tenantId: 'org-1' }, serverId: 'gateway-1' },
        request: new Request('http://localhost/api/messages/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rows }),
        }),
      } as never) as Promise<Response>;
    beforeEach(() => {
      process.env.VERCEL = '1';
      insertMessagesDetailed.mockResolvedValue({
        accepted: 1,
        acceptedClientIds: ['client-1'],
        brainJobId: null,
      });
    });

    it('submits one production message to the ledger and acknowledges the Dev echo without triggering automation', async () => {
      const accountId = 'dev-copy-80000000-0000-4000-8000-000000000001';
      const clientId = `whatsapp:${accountId}:provider-one`;
      const production = inbound({ messageId: 'provider-one', accountId: 'primary-slot' });
      const copy = inbound({ messageId: 'provider-one', accountId, clientId });
      // Independent transport batches can authenticate as the same org. The
      // copy is never passed to the write that emits message.committed.
      insertMessagesDetailed.mockImplementation(async (_org, _server, rows) => ({
        accepted: rows.length,
        acceptedClientIds: rows.map((r: { clientId: string }) => r.clientId),
        brainJobId: null,
      }));
      expect(await (await post([production])).json()).toMatchObject({ accepted: 1 });
      expect(await (await post([copy])).json()).toMatchObject({
        accepted: 1,
        acceptedClientIds: [clientId],
      });
      expect(insertMessagesDetailed.mock.calls.flatMap((args) => args[2])).toEqual([production]);
      await Promise.all(waitUntil.mock.calls.map(([work]) => work));
      expect(handleInboundForReminders).toHaveBeenCalledTimes(1);
    });

    it('hands an accepted one-to-one inbound WhatsApp sender to the reply scan once, via waitUntil', async () => {
      const response = await post([inbound()]);
      expect(response.status).toBe(200);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      await waitUntil.mock.calls[0]![0];
      expect(handleInboundForReminders).toHaveBeenCalledTimes(1);
      expect(handleInboundForReminders).toHaveBeenCalledWith(CTX, ['51999000111@s.whatsapp.net']);
    });

    it('triggers nothing for outbound, group, other-channel, unaccepted or sender-less rows', async () => {
      await post([
        inbound({ direction: 'outbound' }),
        inbound({ isGroup: true }),
        inbound({ channel: 'telegram' }),
        inbound({ clientId: 'not-accepted' }),
        inbound({ senderId: null }),
      ]);
      expect(handleInboundForReminders).not.toHaveBeenCalled();
      expect(waitUntil).not.toHaveBeenCalled();
    });

    it('does not fail the ingest response when the scan rejects or throws', async () => {
      handleInboundForReminders.mockRejectedValueOnce(new Error('scan boom'));
      const failed = await post([inbound()]);
      expect(failed.status).toBe(200);
      await expect(waitUntil.mock.calls[0]![0]).resolves.toBeUndefined(); // caught inside
      handleInboundForReminders.mockImplementationOnce(() => {
        throw new Error('sync boom');
      });
      const threw = await post([inbound()]);
      expect(threw.status).toBe(200);
      expect(await threw.json()).toMatchObject({ ok: true, accepted: 1 });
    });

    it('stays off outside Vercel (the reminders tick is the fallback)', async () => {
      delete process.env.VERCEL;
      await post([inbound()]);
      expect(handleInboundForReminders).not.toHaveBeenCalled();
    });
  });

  it('refuses a stale custody generation: not stored, not acknowledged, no downstream job (S3-T5)', async () => {
    process.env.VERCEL = '1';
    custodyLedgerFence.mockReturnValue({
      admitRows,
      admitPatches,
      refusedRowIds: () => ['stale-1'],
      refusedPatchIds: () => ['stale-patch'],
    });
    insertMessagesDetailed.mockResolvedValue({
      accepted: 0,
      acceptedClientIds: [],
      brainJobId: null,
    });
    const rows = [
      {
        clientId: 'stale-1',
        channel: 'whatsapp',
        direction: 'inbound',
        senderId: 's',
        custodyGeneration: 1,
      },
    ];
    const response = (await POST!({
      locals: { tenantCtx: { tenantId: 'org-1' }, serverId: 'gateway-1' },
      request: new Request('http://localhost/api/messages/ingest', {
        method: 'POST',
        body: JSON.stringify({
          rows,
          patches: [{ clientId: 'stale-patch', agentId: null, sessionKey: 's' }],
        }),
      }),
    } as never)) as Response;
    expect(await response.json()).toMatchObject({
      accepted: 0,
      acceptedClientIds: [],
      refusedClientIds: ['stale-1'],
      patched: 0,
      patchedClientIds: [],
      refusedPatchClientIds: ['stale-patch'],
    });
    // The fence runs inside each write transaction (review 863-m1/m2).
    expect(insertMessagesDetailed).toHaveBeenCalledWith('org-1', 'gateway-1', rows, admitRows);
    expect(applyRoutingPatches).toHaveBeenCalledWith(
      'org-1',
      [{ clientId: 'stale-patch', agentId: null, sessionKey: 's' }],
      admitPatches,
    );
    expect(advanceBrainCorpusJobNow).not.toHaveBeenCalled();
    expect(handleInboundForReminders).not.toHaveBeenCalled();
  });
});
