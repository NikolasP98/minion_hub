<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { expect, waitFor } from 'storybook/test';
  import axe from 'axe-core';
  import WhatsAppPage from '../../../routes/(app)/channels/whatsapp/+page.svelte';

  // Spec 168 FR-01 and FR-08: the page states that are not a single bubble. The page fetches
  // its own data, so each story serves invented rows to that fetch.
  const gateway = { channel: 'prd', label: 'Production gateway' };
  const front = {
    accountId: '51900000663',
    label: 'Recepción',
    masked: '…663',
    personal: false,
    receiveOnly: false,
    linked: true,
    sendable: true,
  };
  const at = (minutesAgo: number) => Date.UTC(2026, 11, 10, 15, 30) - minutesAgo * 60_000;
  const row = (chatId: string, name: string, content: string, minutesAgo: number) => ({
    accountId: front.accountId,
    chatId,
    direction: 'inbound',
    content,
    occurredAt: at(minutesAgo),
    senderName: name,
    senderHandle: null,
    sendState: null,
  });
  const conversations = [
    row('+51911111001', 'Cliente de prueba', 'Hola, ¿tienen cita el jueves?', 3),
    row('+51911111002', 'Otra clienta', '¿Cuánto cuesta la limpieza?', 40),
    row('+51911111003', 'Paciente demo', 'Gracias, nos vemos mañana.', 180),
  ];
  const thread = [
    {
      clientId: 'in-1',
      direction: 'inbound',
      content: 'Hola, ¿tienen cita el jueves?',
      occurredAt: at(5),
      accountId: front.accountId,
      senderName: 'Cliente de prueba',
      sendState: null,
    },
    {
      clientId: 'out-1',
      direction: 'outbound',
      content: 'Sí, a las 10:00 o a las 16:00.',
      occurredAt: at(3),
      accountId: front.accountId,
      senderName: null,
      sendState: 'sent',
    },
  ];

  function serve(accounts: (typeof front)[]) {
    return () => {
      const real = globalThis.fetch;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input), location.href);
        if (url.pathname !== '/api/messages') return real(input, init);
        const view = url.searchParams.get('view');
        if (view === 'accounts') return Response.json({ gateway, catalog: 'ok', accounts });
        if (view === 'conversations')
          return Response.json({ gateway, catalog: 'ok', conversations });
        return Response.json({ messages: thread });
      };
      return () => {
        globalThis.fetch = real;
      };
    };
  }

  const pageState = (selection: { accountId: string | null; chatId: string | null }) => ({
    sveltekit_experimental: {
      state: {
        page: {
          url: new URL('http://localhost/channels/whatsapp'),
          data: {
            activeOrgId: 'org-demo',
            user: { role: 'user' },
            permissions: { permissions: ['crm:view', 'crm:edit', 'channels:view'] },
            selection,
          },
        },
      },
    },
  });
  const none = { accountId: null, chatId: null };
  const data = (over: object = {}) => ({ channel: 'prd', gateway, selection: none, ...over });

  const selectedNameContrast = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    // The page fetches asynchronously: an empty canvas must not pass the contrast check.
    const selectedName = () => canvasElement.querySelector<HTMLElement>('.current .wa-row-name');
    await waitFor(() => expect(selectedName()).toHaveTextContent(conversations[0].senderName));
    const name = selectedName();
    if (!name) throw new Error('selected conversation name was not rendered');
    await expect(name).toBeVisible();
    const result = await axe.run(name, { runOnly: ['color-contrast'] });
    await expect(result.violations, JSON.stringify(result.violations)).toEqual([]);
    await expect(result.incomplete, 'selected-name contrast must be measurable').toEqual([]);
    await expect(
      result.passes.find((rule) => rule.id === 'color-contrast')?.nodes.length,
      'axe must measure the selected conversation name',
    ).toBeGreaterThan(0);
  };

  const { Story } = defineMeta({
    title: 'Channels/WhatsAppPage',
    component: WhatsAppPage,
    parameters: { layout: 'fullscreen', ...pageState(none) },
  });
</script>

<Story name="Conversation list" args={{ data: data() as never }} beforeEach={serve([front])} />

<Story
  name="Thread open"
  args={{
    data: data({ selection: { accountId: front.accountId, chatId: '+51911111001' } }) as never,
  }}
  parameters={pageState({ accountId: front.accountId, chatId: '+51911111001' })}
  beforeEach={serve([front])}
  play={selectedNameContrast}
/>

<Story
  name="Account not linked"
  args={{ data: data({ selection: { accountId: front.accountId, chatId: null } }) as never }}
  parameters={pageState({ accountId: front.accountId, chatId: null })}
  beforeEach={serve([{ ...front, linked: false, sendable: false }])}
/>

<Story name="No gateway (Production)" args={{ data: data({ gateway: null }) as never }} />

<Story name="No gateway (Dev)" args={{ data: data({ gateway: null, channel: 'dev' }) as never }} />
