import { z } from 'zod';
import { customPageDocument, rowResult, savedPage, type PageCommand } from './document';

const result = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('validated'), document: customPageDocument }),
  z.object({ kind: z.literal('committed'), page: savedPage }),
  z.object({ kind: z.literal('rows'), componentId: z.string(), value: rowResult }),
]);
const failure = z.object({ error: z.string(), field: z.string().optional() });

export class CustomPageClientError extends Error {
  constructor(
    readonly code: string,
    readonly field?: string,
    readonly status?: number,
  ) {
    super(code);
  }
}

export async function sendPageCommand(
  id: string,
  command: PageCommand,
  signal: AbortSignal,
  endpoint = `/api/custom-pages/${encodeURIComponent(id)}`,
) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(command),
    signal,
  });
  const raw: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = failure.safeParse(raw);
    throw new CustomPageClientError(
      parsed.success
        ? parsed.data.error
        : response.status === 403
          ? 'forbidden'
          : response.status === 404
            ? 'not_found'
            : 'request_failed',
      parsed.success ? parsed.data.field : undefined,
      response.status,
    );
  }
  const parsed = result.safeParse(raw);
  if (!parsed.success) throw new CustomPageClientError('request_failed');
  return parsed.data;
}
