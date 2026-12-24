export type SendReceiptOutcome =
  { status: 'sent' } | { status: 'not_sent'; reason?: string } | { status: 'unknown' };

export type SendReceipt = SendReceiptOutcome & { id: string };
type InteractionResult = SendReceiptOutcome | { status: 'plugin_disabled' };

/**
 * A send that was in flight at Off leaves its thread and settles here once.
 * Scope changes clear the tracker without cancelling an admitted send.
 */
export class OffSendReceipts {
  private pending = new Map<string, { channel: string; detached: boolean }>();
  lines = $state<SendReceipt[]>([]);

  start(id: string, channel: string): void {
    this.pending.set(id, { channel, detached: false });
  }

  detach(channel: string): void {
    for (const send of this.pending.values()) {
      if (send.channel === channel) send.detached = true;
    }
  }

  finish(id: string, outcome: InteractionResult): boolean {
    const send = this.pending.get(id);
    this.pending.delete(id);
    if (!send?.detached) return false;
    if (outcome.status !== 'plugin_disabled') this.lines = [...this.lines, { id, ...outcome }];
    return true;
  }

  reset(): void {
    this.pending.clear();
    this.lines = [];
  }
}

export async function postInteractiveMessage(
  url: string,
  payload: object,
): Promise<InteractionResult> {
  const unknown = { status: 'unknown' } as const;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const send = async (): Promise<InteractionResult> => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await response.json().catch(() => null)) as {
        outcome?: string;
        code?: string;
        reason?: string;
      } | null;
      if (response.status === 404 && body?.code === 'plugin_disabled')
        return { status: 'plugin_disabled' };
      if (response.status === 200 && body?.outcome === 'accepted') return { status: 'sent' };
      if (response.status === 202 || (response.status >= 500 && !body?.code)) return unknown;
      return { status: 'not_sent', reason: body?.reason ?? body?.code };
    };
    // A UI deadline is not a cancellation signal for the admitted operation.
    return await Promise.race([
      send(),
      new Promise<InteractionResult>((resolve) => {
        timer = setTimeout(() => resolve(unknown), 30_000);
      }),
    ]);
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}
