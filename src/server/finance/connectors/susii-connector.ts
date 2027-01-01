import {
  registerConnector,
  type FinanceConnector,
  type CanonicalInvoice,
  type PullPage,
} from '../connector';
import { SusiiClient, SusiiResponseError } from './susii-client';
import { mapSusiiSale } from './susii-mapper';

function makeClient(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
  probeOnly = false,
) {
  const username = secrets.username;
  const password = secrets.password;
  const businessId = Number(config.businessId);
  if (!username || !password || !Number.isInteger(businessId) || businessId < 1) {
    throw new Error(
      'susii connector requires secrets.username, secrets.password, config.businessId',
    );
  }
  return { client: new SusiiClient({ username, password }, probeOnly), businessId };
}

export const susiiConnector: FinanceConnector = {
  provider: 'susii',
  async *pullPages({ config, secrets, since, cursor }): AsyncIterable<PullPage> {
    const { client, businessId } = makeClient(config, secrets);
    for await (const page of client.salesPages({ businessId, since, cursor })) {
      yield {
        invoices: page.results.map((s) => mapSusiiSale(s as Record<string, unknown>)),
        cursor: page.next,
      };
    }
  },
  async *pull(opts): AsyncIterable<CanonicalInvoice> {
    for await (const page of susiiConnector.pullPages(opts)) yield* page.invoices;
  },
  async count({ config, secrets, since }): Promise<number | null> {
    const { client, businessId } = makeClient(config, secrets);
    return client.count({ businessId, since });
  },
};

/** Verify the saved login can read the selected business without importing. */
export async function probeSusiiCredentials(
  config: Record<string, unknown>,
  credentials: () => Record<string, string>,
): Promise<{ status: 'valid' | 'invalid' | 'unavailable'; message: string }> {
  try {
    const { client, businessId } = makeClient(config, credentials(), true);
    const count = await client.count({ businessId });
    if (count !== null) return { status: 'valid', message: 'Susii connection verified.' };
  } catch (cause) {
    if (cause instanceof SusiiResponseError && [400, 401, 403].includes(cause.status)) {
      return { status: 'invalid', message: 'Susii refused the login or access to this business.' };
    }
  }
  return { status: 'unavailable', message: 'Could not verify access to this Susii business.' };
}

registerConnector(susiiConnector);
