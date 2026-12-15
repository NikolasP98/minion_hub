import { describe, expect, it, vi } from 'vitest';
import { guarded } from './guarded-query';

describe('guarded() (spec 204 review R3-n1)', () => {
  it('rethrows a programming error unchanged, so its stack is kept', async () => {
    const bug = new TypeError('cannot read properties of undefined');
    await expect(
      guarded('custody', async () => {
        throw bug;
      }),
    ).rejects.toBe(bug);
  });

  it('turns a driver error carrying query parameters into 503 and logs only its SQLSTATE', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const driver = Object.assign(new Error('Failed query, params: synthetic-nonce'), {
      query: 'select 1',
      params: ['synthetic-nonce'],
      cause: { code: '53300' },
    });
    const thrown = await guarded('custody', Promise.reject(driver)).catch((e: unknown) => e);
    expect(thrown).toMatchObject({ status: 503 });
    expect(JSON.stringify(logged.mock.calls)).toBe('[["[custody] query failed","53300"]]');
    logged.mockRestore();
  });

  it('a driver error without a SQLSTATE (connection refused) is still kept out of the log', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const driver = Object.assign(new Error('Failed query, params: synthetic-nonce'), {
      params: ['synthetic-nonce'],
    });
    await expect(guarded('custody', Promise.reject(driver))).rejects.toMatchObject({
      status: 503,
    });
    expect(JSON.stringify(logged.mock.calls)).not.toContain('synthetic-nonce');
    logged.mockRestore();
  });
});
