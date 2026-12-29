import { afterEach, expect, it, vi } from 'vitest';
import { fetchConfig, provisionState, resetState, saveConfig } from './provision.svelte';

afterEach(() => {
  resetState();
  vi.unstubAllGlobals();
});

it('M2 sends changed channel flags only when using a loaded provision form', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: true, config: { enableWhatsapp: true } }))
    .mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', request);
  await fetchConfig('synthetic-server');
  provisionState.config.enableTelegram = true;
  await saveConfig('synthetic-server');
  const body = JSON.parse(request.mock.calls[1][1].body);
  expect(body.enableTelegram).toBe(true);
  expect(body).not.toHaveProperty('enableWhatsapp');
  expect(body).not.toHaveProperty('enableDiscord');
});
