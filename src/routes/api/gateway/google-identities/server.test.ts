import { it } from 'vitest';
import {
  expectRetiredGoogleBroker,
  gatewayBrokerRequest,
} from '$server/test-utils/retired-google-broker';

const { GET } = await import('./+server');

it('denies a valid gateway broker request before Google credential work', async () => {
  const response = await GET(gatewayBrokerRequest('/api/gateway/google-identities'));
  await expectRetiredGoogleBroker(response);
});
