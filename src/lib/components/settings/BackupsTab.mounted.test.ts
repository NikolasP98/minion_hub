// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ invalidate: vi.fn() }));
vi.mock('$lib/state/gateway/connection.svelte', () => ({ conn: { connected: true } }));
vi.mock('$lib/state/features/hosts.svelte', () => ({ hostsState: { activeHostId: 'server-1' } }));
import * as m from '$lib/paraglide/messages';
import { setLanguageTag } from '$lib/paraglide/runtime';
import BackupsTab from './BackupsTab.svelte';

const snapshot = {
  id: 'stored-1',
  serverId: 'server-1',
  snapshotPath: '/backups/clinic/stored',
  timestamp: '2027-01-01T10:00:00.000Z',
  sizeBytes: 2048,
  status: 'complete',
};
let ending = '';
let refusal: { code: string; error: string } | null = null;
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Response.json({ ok: false, ...refusal }, { status: 400 })
        : String(input).endsWith('/restore')
          ? new Response(`data: {"type":"log","line":"copying"}\n\n${ending}`)
          : Response.json({ ok: true, snapshots: [snapshot] }),
    ),
  );
});
afterEach(() => {
  cleanup();
  setLanguageTag('en');
  vi.unstubAllGlobals();
});

it.each([
  ['complete', 'event: done\ndata: {"status":"complete"}\n\n', false],
  ['failed', 'event: done\ndata: {"status":"failed"}\n\n', true],
  ['cut off', '', true],
])('a %s restore shows an error only when it did not finish', async (_name, end, shown) => {
  ending = end;
  const view = render(BackupsTab, { initialConfig: { backupHost: 'backup.invalid' } });
  await fireEvent.click(await view.findByRole('button', { name: m.backup_restore() }));
  await fireEvent.click(view.getAllByRole('button', { name: m.backup_restore() }).at(-1)!);
  await view.findByText('copying');
  await vi.waitFor(() =>
    expect(
      (view.getAllByRole('button', { name: m.backup_restore() })[0] as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  expect(view.queryByRole('alert')?.textContent ?? null).toBe(
    shown ? m.backup_restoreFailed() : null,
  );
});

it.each([
  ['en', 'backup_host_missing', 'Set the host under Backup Destination first.'],
  ['es', 'backup_host_missing', 'Primero configura el host en Destino de copia de seguridad.'],
  ['es', 'backup_folder_missing', 'no se eliminó nada'],
  ['es', 'backup_delete_failed', 'no eliminó los archivos'],
] as const)('a refused delete is explained (%s, %s)', async (language, code, text) => {
  setLanguageTag(language);
  refusal = { code, error: 'English from the server' };
  const view = render(BackupsTab, { initialConfig: {} });
  await fireEvent.click(await view.findByRole('button', { name: m.common_delete() }));
  expect((await view.findByRole('alert')).textContent).toContain(text);
  expect(view.getByRole('button', { name: m.common_delete() })).toBeTruthy();
});
