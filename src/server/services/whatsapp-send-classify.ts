/**
 * Spec 168 contract 2, "Classification": what one `channels.send` call on the page means,
 * from its result or error. The rules apply in order; the first match wins.
 */
export type RefusalReason = 'connect' | 'invalid' | 'no_listener' | 'empty_text';

export type SendClassification =
  | { outcome: 'accepted'; messageId: string | null }
  | { outcome: 'unknown' }
  | { outcome: 'refused'; reason: RefusalReason };

const OK_FALSE_PREFIX = 'gateway channels.send failed: ';
const NO_LISTENER = ['No active WhatsApp Web listener', 'cannot send messages on this gateway'];

export type SendCallResult = { ok: true; value: unknown } | { ok: false; error: unknown };

export function classifySendResult(result: SendCallResult): SendClassification {
  if (result.ok) {
    const messageId = (result.value as { messageId?: unknown } | null)?.messageId;
    // Rule 5: text that sanitises to nothing returns messageId "" without sending.
    if (messageId === '') return { outcome: 'refused', reason: 'empty_text' };
    // Rule 6.
    return { outcome: 'accepted', messageId: typeof messageId === 'string' ? messageId : null };
  }
  const message = result.error instanceof Error ? result.error.message : String(result.error ?? '');
  // Rule 1: the failure happened after dispatch; the message may have gone out.
  if (message.includes('(request sent)')) return { outcome: 'unknown' };
  // Rule 2: connect refusal, timeout/close/socket error before dispatch.
  if (!message.startsWith(OK_FALSE_PREFIX)) return { outcome: 'refused', reason: 'connect' };
  const body = parseErrorBody(message.slice(OK_FALSE_PREFIX.length));
  const code = typeof body?.code === 'string' ? body.code : null;
  const text = typeof body?.message === 'string' ? body.message : '';
  // Rule 3: refused before the handler or before dispatch.
  if (code === 'INVALID_REQUEST' || code === 'FORBIDDEN')
    return { outcome: 'refused', reason: 'invalid' };
  // Rule 4: no listener, checked before sending.
  if (code === 'UNAVAILABLE' && NO_LISTENER.some((needle) => text.includes(needle)))
    return { outcome: 'refused', reason: 'no_listener' };
  // Rule 7: any other ok:false, or a body that does not parse.
  return { outcome: 'unknown' };
}

function parseErrorBody(raw: string): { code?: unknown; message?: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
