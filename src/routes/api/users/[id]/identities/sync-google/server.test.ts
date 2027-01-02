import { expect, it } from 'vitest';
import { POST } from './+server';

it('retires the old mixed credential contract regardless of authentication context', async () => {
  const res = await POST({
    locals: { user: { id: 'fixture' }, tenantCtx: { tenantId: 'fixture-org' } },
  } as never);
  expect(res.status).toBe(503);
  expect(res.headers.get('location')).toBeNull();
  expect(await res.json()).toEqual({ error: 'Google Workspace is unavailable.' });
});
