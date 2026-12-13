import { expect, it, vi } from 'vitest';
import { getOrgTransactionDb, type getCoreDb } from '$server/db/pg-client';
import { setWhatsAppDisabledForLease } from './org-config-sync.service';

vi.mock('$server/db/pg-client', () => ({ getOrgTransactionDb: vi.fn() }));

it.each([true, false])('uses the transaction-only pool for a lease match of %s', async (held) => {
  type Db = ReturnType<typeof getCoreDb>;
  const general = { transaction: vi.fn() };
  const upsert = vi.fn(async () => {});
  const values = vi.fn(() => ({ onConflictDoUpdate: upsert }));
  const tx = {
    execute: vi
      .fn()
      .mockResolvedValueOnce(held ? [{ gateway_id: 'gateway-a' }] : [])
      .mockResolvedValueOnce([{ role: 'postgres', timeout: '0' }])
      .mockResolvedValue([]),
    insert: vi.fn(() => ({ values })),
  };
  const dedicated = {
    transaction: vi.fn(async (run: (handle: typeof tx) => Promise<boolean>) => run(tx)),
  };
  vi.mocked(getOrgTransactionDb).mockReturnValueOnce(dedicated as unknown as Db);

  await expect(
    setWhatsAppDisabledForLease(
      { db: general as unknown as Db, tenantId: 'org-a' },
      { gatewayId: 'gateway-a', acquiredAt: '123', channel: 'prd' },
      true,
    ),
  ).resolves.toBe(held);
  expect(getOrgTransactionDb).toHaveBeenCalledWith(general);
  expect(general.transaction).not.toHaveBeenCalled();
  expect(dedicated.transaction).toHaveBeenCalledOnce();
  expect(tx.execute).toHaveBeenCalledTimes(held ? 4 : 1);
  expect(upsert).toHaveBeenCalledTimes(held ? 1 : 0);
  if (held) {
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-a', gatewayId: 'gateway-a', disabled: true }),
    );
  }
});
