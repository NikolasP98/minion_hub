<script lang="ts" module>
  export type BubbleState = 'pending' | 'sent' | 'failed' | 'unconfirmed';

  export interface ThreadMessage {
    /** The row's client ID, or the local bubble's UUID. */
    clientId: string;
    direction: 'inbound' | 'outbound';
    content: string;
    /** ISO time. */
    occurredAt: string;
    accountId: string;
    senderName: string | null;
    /** `null` for inbound; a server `unknown` is shown as `unconfirmed`. */
    state: BubbleState | null;
    /** Why a failed send was refused, shown under the bubble. */
    note?: string | null;
    /** True while no server row has this client ID. */
    local: boolean;
  }

  export interface ThreadAccount {
    label: string;
    masked: string;
    receiveOnly: boolean;
    linked: boolean | null;
  }

  export interface ConversationThreadProps {
    messages: ThreadMessage[];
    account: ThreadAccount | null;
    canSend: boolean;
    sending?: boolean;
    onsend: (text: string) => void;
    onretry: (clientId: string) => void;
    onsendagain: (clientId: string) => void;
    emptyText?: string;
    /** The composer text; bind it so the host can keep a half-typed reply across a reload. */
    draft?: string;
  }
</script>

<script lang="ts">
  import { Paperclip, SendHorizontal } from 'lucide-svelte';
  import { Textarea } from '@minion-stack/ui';
  import { Button, EmptyState, iconSizes } from '$lib/components/ui';
  import { formatTime } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';

  /**
   * Spec 168 FR-04/FR-07: one WhatsApp thread with its composer. Presentational only:
   * the host owns fetching, the account set and the send state machine, so the dock and
   * the CRM card can mount the same component later.
   */
  let {
    messages,
    account,
    canSend,
    sending = false,
    onsend,
    onretry,
    onsendagain,
    emptyText,
    draft = $bindable(''),
  }: ConversationThreadProps = $props();

  /** The unconfirmed bubble whose "send again" warning is open. */
  let confirming = $state<string | null>(null);

  const stateLabel: Record<BubbleState, () => string> = {
    pending: m.waChat_stateSending,
    sent: m.waChat_stateSent,
    failed: m.waChat_stateFailed,
    unconfirmed: m.waChat_stateUnconfirmed,
  };

  function maskedAccount(accountId: string): string {
    const digits = accountId.replace(/\D/g, '');
    return digits.length >= 3 ? `…${digits.slice(-3)}` : '';
  }

  function submit(event?: Event) {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || !canSend) return;
    onsend(text);
    draft = '';
  }

  function onComposerKey(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) submit(event);
  }
</script>

<section class="wa-thread">
  <ol class="wa-thread-list" aria-label={m.waChat_threadLabel()} aria-live="polite">
    {#if messages.length === 0}
      <li class="wa-thread-empty">
        <EmptyState title={emptyText ?? m.waChat_emptyThread()} compact />
      </li>
    {/if}
    {#each messages as msg (msg.clientId)}
      <li class="bubble-row" class:outbound={msg.direction === 'outbound'}>
        <div
          class="bubble"
          class:outbound={msg.direction === 'outbound'}
          data-state={msg.state ?? 'inbound'}
          data-testid="wa-bubble"
        >
          {#if msg.direction === 'inbound' && msg.senderName}
            <span class="bubble-sender t-caption">{msg.senderName}</span>
          {/if}
          {#if msg.content.trim()}
            <span class="bubble-text t-body">{msg.content}</span>
          {:else}
            <span class="bubble-media t-caption">
              <Paperclip size={iconSizes.xs} aria-hidden="true" />
              {m.waChat_attachment()}
            </span>
          {/if}
          <span class="bubble-meta t-caption">
            {#if msg.direction === 'outbound' && maskedAccount(msg.accountId)}
              <span class="bubble-account">{maskedAccount(msg.accountId)}</span>
            {/if}
            <time datetime={msg.occurredAt}>{formatTime(msg.occurredAt)}</time>
            {#if msg.state}
              <span class="bubble-state">{stateLabel[msg.state]()}</span>
            {/if}
          </span>
          {#if msg.state === 'failed' && msg.note}
            <span class="bubble-note t-caption">{msg.note}</span>
          {/if}
          {#if msg.state === 'failed' || msg.state === 'unconfirmed'}
            <span class="bubble-actions">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!canSend}
                onclick={() => onretry(msg.clientId)}>{m.waChat_retry()}</Button
              >
              {#if msg.state === 'unconfirmed' && confirming !== msg.clientId}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!canSend}
                  onclick={() => (confirming = msg.clientId)}>{m.waChat_sendAgain()}</Button
                >
              {/if}
            </span>
            {#if confirming === msg.clientId}
              <span class="bubble-warning t-caption" role="alert">
                {m.waChat_sendAgainWarning()}
                <span class="bubble-actions">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onclick={() => {
                      confirming = null;
                      onsendagain(msg.clientId);
                    }}>{m.waChat_sendAgainConfirm()}</Button
                  >
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onclick={() => (confirming = null)}>{m.waChat_cancel()}</Button
                  >
                </span>
              </span>
            {/if}
          {/if}
        </div>
      </li>
    {/each}
  </ol>

  {#if account}
    <p class="sending-from t-caption" data-testid="wa-sending-from">
      {m.waChat_sendingFrom({ label: account.label, masked: account.masked })}
      {#if account.linked === false}
        <span class="account-flag warning">{m.waChat_notLinked()}</span>
      {:else if account.receiveOnly}
        <span class="account-flag">{m.waChat_receiveOnly()}</span>
      {/if}
    </p>
  {/if}

  {#if canSend}
    <form class="composer" data-composer-channel="whatsapp" onsubmit={submit}>
      <Textarea
        class="composer-field"
        ariaLabel={m.waChat_composerLabel()}
        placeholder={m.waChat_composerPlaceholder()}
        rows={1}
        resize="none"
        bind:value={draft}
        onkeydown={onComposerKey}
      />
      <Button
        type="submit"
        variant="primary"
        size="icon"
        loading={sending}
        disabled={!draft.trim()}
        aria-label={m.chat_send()}
      >
        <SendHorizontal size={iconSizes.sm} aria-hidden="true" />
      </Button>
    </form>
  {/if}
</section>

<style>
  .wa-thread {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  .wa-thread-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    margin: 0;
    list-style: none;
  }
  .wa-thread-empty {
    margin: auto;
  }
  .bubble-row {
    display: flex;
    justify-content: flex-start;
  }
  .bubble-row.outbound {
    justify-content: flex-end;
  }
  .bubble {
    max-width: min(75%, 36rem);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-lg);
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  .bubble.outbound {
    background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface-1));
  }
  .bubble[data-state='failed'] {
    border-color: var(--color-danger-border);
    background: var(--color-danger-surface);
  }
  .bubble[data-state='unconfirmed'] {
    border-color: var(--color-warning-border);
    background: var(--color-warning-surface);
  }
  .bubble-sender {
    font-weight: 600;
    color: var(--color-text-secondary);
  }
  .bubble-text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .bubble-media {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-style: italic;
    color: var(--color-text-secondary);
  }
  .bubble-meta {
    align-self: flex-end;
    display: inline-flex;
    gap: var(--space-2);
    color: var(--color-text-tertiary);
  }
  .bubble-note {
    color: var(--color-danger-fg);
  }
  .bubble[data-state='failed'] .bubble-state {
    color: var(--color-danger-fg);
  }
  .bubble[data-state='unconfirmed'] .bubble-state {
    color: var(--color-warning-fg);
  }
  .bubble-actions {
    display: inline-flex;
    align-self: flex-end;
    gap: var(--space-1);
  }
  .bubble-warning {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    color: var(--color-warning-fg);
  }
  .sending-from {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin: 0;
    padding: var(--space-2) var(--space-3) 0;
    color: var(--color-text-secondary);
    border-top: 1px solid var(--color-border);
  }
  .account-flag {
    color: var(--color-text-tertiary);
  }
  .account-flag.warning {
    color: var(--color-warning-fg);
  }
  .composer {
    display: flex;
    align-items: flex-end;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3) var(--space-3);
  }
  .composer :global(.composer-field) {
    flex: 1;
    min-width: 0;
  }
</style>
