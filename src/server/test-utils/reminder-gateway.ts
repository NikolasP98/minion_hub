/** Fixture RPC target that reports one owned sender and records only sends. */
export async function reminderGatewayFixture(
  orgId: string,
  accountId: string,
  send: (method: string, params: Record<string, unknown>) => unknown,
) {
  return {
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'channels.status') {
        return { channelAccounts: { whatsapp: [{ accountId, orgIds: [orgId] }] } };
      }
      if (method !== 'channels.send') throw new Error(`Unexpected reminder method: ${method}`);
      return send(method, params);
    },
  };
}
