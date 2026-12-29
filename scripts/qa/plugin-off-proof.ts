import { unflatten } from 'devalue';
import { ROUTE_DESIGN_BY_PATTERN } from '../../src/lib/routes/route-design-manifest';

const schemas = [
  'ui-list',
  'layout',
  'settings-plugins',
  'crm-contact',
  'crm-dashboard',
  'server-channels',
  'server-channel',
  'dev-copies',
  'accounts',
  'picker',
  'follow-up',
  'stats',
] as const;
type Schema = (typeof schemas)[number];
export type Observation = {
  schema: Schema;
  org: string;
  profile: string;
  status: number;
  data: unknown;
};
type Identity = Pick<Observation, 'org' | 'profile'>;
export type PageCell = {
  path: string;
  state: 'on' | 'off';
  status: number;
  destinations?: readonly string[];
};

const offPages = new Set([
  '/plugins/whatsapp',
  '/channels/whatsapp',
  '/channels/whatsapp/diagnostics',
]);

export function validatePageCells(cells: ReadonlyArray<PageCell>) {
  if (!cells.length) throw new Error('No browser page cells');
  for (const { path, state, status, destinations } of cells) {
    if (path === '/settings/pulse') throw new Error('Pulse settings are personal-only');
    const route = ROUTE_DESIGN_BY_PATTERN.get(path);
    if (route?.kind === 'redirect') {
      const declared = [route.target, ...(route.alternates ?? [])];
      if (!destinations?.length || destinations.some((target) => !declared.includes(target))) {
        throw new Error(`${path} is a redirect. Check its destination's ready condition.`);
      }
    }
    const expected = offPages.has(path) && state === 'off' ? 404 : 200;
    if (status !== expected) throw new Error(`${path} must expect ${expected}, got ${status}`);
  }
}

function at(data: unknown, segments: string[]): unknown[] {
  if (!segments.length) return [data];
  const [field, ...rest] = segments;
  if (!data || typeof data !== 'object') return [];
  if (field === '[]') return Array.isArray(data) ? data.flatMap((item) => at(item, rest)) : [];
  return at((data as Record<string, unknown>)[field], rest);
}

const contains = (data: unknown, path: string, value: unknown) =>
  at(data, path.replaceAll('[]', '.[]').split('.')).includes(value);
const isWhatsApp = (value: string) => value.toLowerCase() === 'whatsapp';
const present = (data: unknown, path: string) => contains(data, path, 'whatsapp');

function findWhatsApp(value: unknown, path = '', seen = new Set<object>()): string[] {
  if (typeof value === 'string') {
    if (/(?:^|\.)(?:title|description|body|text|label|name)$/.test(path)) return [];
    return isWhatsApp(value) ? [path] : [];
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return [];
  const ancestors = new Set(seen).add(value);
  if (Array.isArray(value))
    return value.flatMap((item) => findWhatsApp(item, path + '[]', ancestors));
  return Object.entries(value).flatMap(([key, item]) => {
    const property = path ? `${path}.${key}` : key;
    return [...(isWhatsApp(key) ? [property] : []), ...findWhatsApp(item, property, ancestors)];
  });
}

export function checkPluginOffEvidence(
  records: readonly Observation[],
  tenants: { A: Identity; B: Identity },
  storedDuringOffId: string,
) {
  if (!storedDuringOffId || tenants.A.org === tenants.B.org)
    throw new Error('Distinct QA fixture identities required');
  for (const [side, identity] of Object.entries(tenants)) {
    const off = side === 'B';
    for (const schema of schemas) {
      const fail = (why: string): never => {
        throw new Error(`${schema} for ${identity.org}/${identity.profile}: ${why}`);
      };
      const matching = records.filter(
        (record) =>
          record.schema === schema &&
          record.org === identity.org &&
          record.profile === identity.profile,
      );
      if (!matching.length) fail('expected authenticated response was not observed');
      for (const { data, status } of matching) {
        const typedRefusal = off && (schema === 'server-channel' || schema === 'dev-copies');
        if (status !== (typedRefusal ? 404 : 200)) fail(`unexpected HTTP status ${status}`);
        if (typedRefusal) {
          if (!contains(data, 'code', 'plugin_disabled'))
            fail('missing typed plugin_disabled refusal');
          const forbidden = findWhatsApp(data);
          if (forbidden.length) fail(`unexpected structured value at ${forbidden[0]}`);
          continue;
        }
        const need = (path: string, expected = true) => {
          if (present(data, path) !== expected) fail(`unexpected WhatsApp presence at ${path}`);
        };
        const requireArray = (path: string) => {
          if (!at(data, path.split('.')).some(Array.isArray)) fail(`expected list at ${path}`);
        };
        let permittedOff: string[] = [];
        switch (schema) {
          case 'ui-list':
            requireArray('off');
            requireArray('entries');
            need('off[]', off);
            need('entries[].pluginId', !off);
            permittedOff = ['off[]'];
            break;
          case 'layout':
            requireArray('pluginsOff');
            need('pluginsOff[]', off);
            permittedOff = ['pluginsOff[]'];
            break;
          case 'settings-plugins':
            requireArray('entries');
            requireArray('offEntries');
            need('offEntries[].pluginId', off);
            need('entries[].pluginId', !off);
            permittedOff = ['offEntries[].pluginId'];
            break;
          case 'crm-contact':
            need('crm.identities[].channel');
            need('crm.timeline[].channel');
            if (
              off &&
              !at(data, ['crm', 'timeline', '[]']).some(
                (row) =>
                  contains(row, 'channel', 'whatsapp') &&
                  contains(row, 'source_id', storedDuringOffId),
              )
            ) {
              fail(`WhatsApp record ${storedDuringOffId} stored during Off is absent`);
            }
            permittedOff = ['crm.identities[].channel', 'crm.timeline[].channel'];
            break;
          case 'crm-dashboard':
            need('crm.streamed.stats.channels[].channel');
            permittedOff = ['crm.streamed.stats.channels[].channel'];
            break;
          case 'server-channels':
            requireArray('channels');
            need('channels[].type', !off);
            if (!contains(data, 'channels[].type', 'telegram')) fail('missing Telegram server row');
            break;
          case 'server-channel':
            need('channel.type');
            break;
          case 'dev-copies':
            requireArray('copies');
            break;
          case 'accounts':
            requireArray('scope.added');
            requireArray('scope.available');
            need('scope.added[].channel', !off);
            if (!contains(data, 'scope.added[].channel', 'telegram'))
              fail('missing Telegram CRM account');
            break;
          case 'picker':
            requireArray('identities');
            need('identities[].channel', !off);
            if (!contains(data, 'identities[].channel', 'telegram'))
              fail('missing Telegram identity');
            break;
          case 'follow-up':
            requireArray('accounts');
            if (off) {
              if (!contains(data, 'followUp', null) || at(data, ['accounts', '[]']).length) {
                fail('Off follow-up config and account picker must be empty');
              }
              if (!at(data, ['rows', '[]']).length) fail('missing retained follow-up activity');
            } else if (!at(data, ['accounts', '[]']).length || contains(data, 'followUp', null)) {
              fail('missing enabled fixture account or follow-up config');
            }
            break;
          case 'stats':
            if (
              !at(data, ['persisted']).some((count) => typeof count === 'number' && count > 0) ||
              !at(data, ['latestPersistedAt']).some((date) => typeof date === 'number' && date > 0)
            ) {
              fail('missing retained WhatsApp ingest counts');
            }
            break;
        }
        if (off) {
          const forbidden = findWhatsApp(data).find((path) => !permittedOff.includes(path));
          if (forbidden) fail(`unexpected structured value at ${forbidden}`);
        }
      }
    }
  }
}

type PageNode = { type: string; data?: unknown };
type DataLine = { type: 'data'; nodes: Array<PageNode | null> };
type ChunkLine = { type: 'chunk'; id: string; data?: unknown; error?: unknown };

/** Accept the browser's actual hydration nodes or SvelteKit's navigation data stream. */
export async function decodePageRecords(input: string | Array<PageNode | null>) {
  const nodes = await decodePageBranches(input);
  return Object.assign({}, ...nodes) as Record<string, unknown>;
}

export async function decodePageBranches(input: string | Array<PageNode | null>) {
  let nodes: Array<PageNode | null>;
  if (typeof input === 'string') {
    const chunks = new Map<string, ChunkLine>();
    let main: DataLine | undefined;
    for (const line of input.split('\n').filter(Boolean)) {
      const item = JSON.parse(line) as DataLine | ChunkLine;
      if (item.type === 'data') main = item;
      else if (item.type === 'chunk') chunks.set(item.id, item);
    }
    if (!main || !Array.isArray(main.nodes)) throw new Error('SvelteKit data record absent');
    function decode(data: unknown): unknown {
      if (!Array.isArray(data) && typeof data !== 'number')
        throw new Error('Invalid SvelteKit data');
      return unflatten(data, {
        Promise: (id: string) => {
          const chunk = chunks.get(id);
          if (!chunk || 'error' in chunk)
            throw new Error(`Streamed record ${id} missing or rejected`);
          return decode(chunk.data);
        },
      });
    }
    nodes = main.nodes.map((node) =>
      node?.type === 'data' ? { ...node, data: decode(node.data) } : null,
    );
  } else {
    nodes = input;
  }
  const data = nodes.filter((node) => node?.type === 'data').map((node) => node?.data);
  return Promise.all(data.map(async (value) => (await settle(value)) as Record<string, unknown>));
}

async function settle(input: unknown): Promise<unknown> {
  const value = await input;
  if (Array.isArray(value)) return Promise.all(value.map(settle));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  return Object.fromEntries(
    await Promise.all(entries.map(async ([key, item]) => [key, await settle(item)])),
  );
}
