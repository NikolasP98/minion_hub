import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { pluginProofAccount, type PluginProofOrg } from './seed/plugin-off-ids';

export type FixtureTarget = { token: string; side: PluginProofOrg; orgId: string };
type Release = 'accepted' | 'refused' | 'unknown';

/** Local offline transport for the signed-in QA run. The Hub owns the switch. */
export async function startPluginProofTransport(targets: FixtureTarget[]) {
  let held: { admit: () => void; text: string } | undefined;
  let failure: string | undefined;
  const dispatches: {
    orgId: string;
    side: PluginProofOrg;
    channel: string;
    text: string;
    clientId: string | null;
  }[] = [];
  const gatewayRequests: string[] = [];

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (/^\/plugins\/(whatsapp|meta-graph|telegram)\//.test(path)) {
      gatewayRequests.push(path);
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(
        '<!doctype html><html lang="en"><title>QA channel controls</title><h1>QA channel controls</h1></html>',
      );
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket) => {
    let target: FixtureTarget | undefined;
    const send = (message: object) => socket.send(JSON.stringify(message));
    send({
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce: randomUUID(), ts: Date.now() },
    });
    socket.on('error', () => {});
    socket.on('message', (message) => {
      const { id, method, params } = JSON.parse(message.toString()) as {
        id: string;
        method: string;
        params: Record<string, unknown>;
      };
      const reply = (payload: object) => send({ type: 'res', id, ok: true, payload });
      const refuse = (code: string) =>
        send({ type: 'res', id, ok: false, error: { code, message: 'Synthetic refusal' } });
      if (method === 'connect') {
        const token = (params.auth as { token?: string } | undefined)?.token;
        target = targets.find((candidate) => candidate.token === token);
        if (!target) return refuse('UNAUTHORIZED');
        return reply({
          type: 'hello-ok',
          protocol: 3,
          server: { version: 'qa-plugin-off', connId: randomUUID() },
          features: { methods: [], events: [] },
          snapshot: {
            presence: [],
            health: {},
            stateVersion: { presence: 0, health: 0 },
            uptimeMs: 0,
          },
          policy: { maxPayload: 100000, maxBufferedBytes: 100000, tickIntervalMs: 30000 },
        });
      }
      if (!target) return refuse('UNAUTHORIZED');
      const { orgId, side } = target;
      switch (method) {
        case 'plugins.ui.list': {
          if (params.orgId && params.orgId !== orgId) {
            failure = 'Plugin inventory left the fixture org';
            return refuse('FORBIDDEN');
          }
          const entries = [
            ['whatsapp', 'WhatsApp', 'settings.plugins'],
            ['whatsapp', 'WhatsApp', 'plugins.controlCenter'],
            ['telegram', 'Telegram', 'settings.plugins'],
            ['meta-graph', 'Meta', 'settings.plugins'],
          ].map(([pluginId, title, slot]) => ({
            pluginId,
            title,
            slot,
            icon: pluginId,
            description: 'Synthetic channel settings',
            entrypoint: 'index.html',
            category: 'channel',
            status: 'loaded',
            enabled: true,
            configEnabled: true,
            orgEnabled: true,
          }));
          return reply({ entries });
        }
        case 'plugins.org.set':
          if (params.orgId !== orgId) {
            failure = 'Plugin toggle left the fixture org';
            return refuse('FORBIDDEN');
          }
          return reply({ ok: true, restartRequired: false });
        case 'channels.status': {
          const channelAccounts = Object.fromEntries(
            (['telegram', 'whatsapp'] as const).map((channel) => [
              channel,
              [
                {
                  accountId: pluginProofAccount(side, channel),
                  orgIds: [orgId],
                  name:
                    channel === 'whatsapp'
                      ? `QA-${side.toUpperCase()}-WA-ACCOUNT`
                      : 'QA-TG-ACCOUNT',
                  enabled: true,
                  linked: true,
                },
              ],
            ]),
          );
          return reply({ channelAccounts, channelOrder: Object.keys(channelAccounts) });
        }
        case 'channels.send': {
          const { channel, accountId, text } = params;
          if (
            (channel !== 'whatsapp' && channel !== 'telegram') ||
            accountId !== pluginProofAccount(side, channel) ||
            typeof text !== 'string'
          ) {
            failure = 'Provider dispatch did not use the expected org account';
            return refuse('FORBIDDEN');
          }
          dispatches.push({
            orgId,
            side,
            channel,
            text,
            clientId: typeof params.idempotencyKey === 'string' ? params.idempotencyKey : null,
          });
          if (held?.text !== text) return reply({ ok: true });
          const current = held;
          held = undefined;
          releaseCallback = {
            text,
            finish(result) {
              if (result === 'unknown') {
                if (socket.readyState === WebSocket.OPEN) socket.close(1011);
              } else if (result === 'refused') {
                refuse('INVALID_REQUEST');
              } else {
                reply({ ok: true });
              }
            },
          };
          current.admit();
          return;
        }
        case 'config.get':
          return reply({
            config: {
              channels: { whatsapp: { enabled: true }, telegram: { enabled: true } },
              bindings: [
                {
                  agentId: 'qa-agent',
                  match: {
                    channel: 'whatsapp',
                    peer: { kind: 'dm', id: 'QA-' + side.toUpperCase() + '-WA-BINDING' },
                  },
                },
                {
                  agentId: 'qa-agent',
                  match: { channel: 'telegram', peer: { kind: 'dm', id: 'QA-TG-BINDING' } },
                },
              ],
            },
            hash: 'qa',
            valid: true,
          });
        case 'config.schema': {
          const transportSchema = (title: string) => ({
            type: 'object',
            properties: { enabled: { type: 'boolean', title } },
          });
          return reply({
            schema: {
              type: 'object',
              properties: {
                channels: {
                  type: 'object',
                  properties: {
                    whatsapp: transportSchema('QA-' + side.toUpperCase() + '-WA-CONFIG'),
                    telegram: transportSchema('QA-TG-CONFIG'),
                  },
                },
              },
            },
            uiHints: {},
          });
        }
        case 'channels.plugins.list':
          return reply({
            plugins: [
              {
                pluginId: 'whatsapp',
                channelType: 'whatsapp',
                label: 'QA-' + side.toUpperCase() + '-WA-LINK',
              },
              { pluginId: 'telegram', channelType: 'telegram', label: 'QA-TG-LINK' },
            ].map((plugin) => ({ ...plugin, link: { mode: 'managed' } })),
          });
        case 'flows.nodes.list':
          return reply({
            nodes: [
              { pluginId: 'whatsapp', label: 'QA-' + side.toUpperCase() + '-WA-PALETTE' },
              { pluginId: 'telegram', label: 'QA-TG-PALETTE' },
            ].map((node) => ({
              ...node,
              id: node.pluginId + '-qa-action',
              kind: 'action',
              channelId: node.pluginId,
            })),
          });
        case 'secrets.list':
          return reply({
            secrets: [
              { ownerPlugin: 'whatsapp', label: 'QA-' + side.toUpperCase() + '-WA-SECRET' },
              { ownerPlugin: 'telegram', label: 'QA-TG-SECRET' },
            ].map((secret) => ({
              ...secret,
              rowKey: secret.ownerPlugin,
              groupKey: secret.ownerPlugin,
              instanceId: null,
              kind: 'static',
              probe: 'fixture',
              configured: false,
              probeStatus: 'missing',
              probeMessage: null,
              lastProbeAt: null,
              updatedAt: 1,
            })),
          });
        case 'chat.history':
          return reply({ messages: [] });
        default:
          return reply({});
      }
    });
  });
  let releaseCallback: { text: string; finish: (result: Release) => void } | undefined;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    dispatches,
    gatewayRequests,
    get failure() {
      return failure;
    },
    hold(text: string) {
      if (held || releaseCallback)
        throw new Error('Synthetic transport already holding a dispatch');
      return new Promise<void>((admit) => {
        held = { admit, text };
      });
    },
    release(result: Release) {
      if (!releaseCallback) throw new Error('No send reached the synthetic dispatch barrier');
      releaseCallback.finish(result);
      releaseCallback = undefined;
    },
    discardHold(text: string) {
      if (held?.text === text) held = undefined;
      if (releaseCallback?.text !== text) return;
      releaseCallback.finish('unknown');
      releaseCallback = undefined;
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve, reject) =>
        server.close((cause) => (cause ? reject(cause) : resolve())),
      );
    },
  };
}
