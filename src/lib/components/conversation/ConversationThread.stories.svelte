<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ConversationThread, { type ThreadMessage } from './ConversationThread.svelte';

  const at = (minutesAgo: number) =>
    new Date(Date.UTC(2026, 11, 10, 15, 30) - minutesAgo * 60_000).toISOString();
  const account = '51900000663';
  const bubble = (
    clientId: string,
    direction: ThreadMessage['direction'],
    content: string,
    state: ThreadMessage['state'],
    minutesAgo: number,
  ): ThreadMessage => ({
    clientId,
    direction,
    content,
    occurredAt: at(minutesAgo),
    accountId: account,
    senderName: direction === 'inbound' ? 'Cliente de prueba' : null,
    state,
    local: state === 'pending' || state === 'failed',
  });

  const conversation: ThreadMessage[] = [
    bubble('in-1', 'inbound', 'Hola, ¿tienen cita el jueves?', null, 30),
    bubble('out-1', 'outbound', 'Sí, a las 10:00 o a las 16:00.', 'sent', 28),
    bubble('in-2', 'inbound', 'A las 16:00, por favor.', null, 20),
  ];
  const front = { label: 'Recepción', masked: '…663', receiveOnly: false, linked: true };

  const { Story } = defineMeta({
    title: 'Conversation/ConversationThread',
    component: ConversationThread,
    tags: ['autodocs'],
    args: {
      messages: conversation,
      account: front,
      canSend: true,
      sending: false,
      onsend: () => {},
      onretry: () => {},
      onsendagain: () => {},
    },
  });
</script>

<!-- Spec 168 FR-07: one story per bubble state, FR-04: the "sending from" line. -->
<Story name="Sent" />

<Story
  name="Sending"
  args={{
    messages: [...conversation, bubble('local-1', 'outbound', 'Listo, la reservo.', 'pending', 0)],
    sending: true,
  }}
/>

<Story
  name="Failed with Retry"
  args={{
    messages: [...conversation, bubble('local-2', 'outbound', 'Listo, la reservo.', 'failed', 1)],
  }}
/>

<Story
  name="Not confirmed"
  args={{
    messages: [
      ...conversation,
      bubble('local-3', 'outbound', 'Listo, la reservo.', 'unconfirmed', 1),
    ],
  }}
/>

<Story name="Receive-only account" args={{ account: { ...front, receiveOnly: true } }} />

<Story name="Account not linked" args={{ account: { ...front, linked: false } }} />

<Story name="Empty thread" args={{ messages: [] }} />

<Story name="Read only" args={{ canSend: false, account: null }} />
