<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import FlowEditor from '../../../routes/(app)/flow-editor/[id]/+page.svelte';

  const id = 'fixture-intake';
  const url = new URL(`http://localhost/flow-editor/${id}`);
  const data = {
    user: {
      id: 'fixture-owner',
      role: 'user',
      displayName: 'Mara',
    },
    activeOrgId: 'fixture-org',
    activeOrgKind: 'personal',
    permissions: { permissions: ['flows:view'], roles: ['manager'] },
    entitlements: { features: [] },
  };
  const flow = {
    id,
    userId: 'fixture-editor',
    name: 'Customer intake',
    active: false,
    nodes: [
      {
        id: 'trigger',
        type: 'trigger',
        position: { x: 40, y: 120 },
        data: { label: 'Incoming message', event: 'message:received', deliverResponse: true },
      },
      {
        id: 'prompt',
        type: 'transform',
        position: { x: 410, y: 120 },
        data: { label: 'Intake message', template: 'Thanks for reaching out. How can we help?' },
      },
    ],
    edges: [
      {
        id: 'intake-edge',
        source: 'trigger',
        sourceHandle: 'out',
        target: 'prompt',
        targetHandle: 'in',
        type: 'flow',
      },
    ],
  };

  const { Story } = defineMeta({
    title: 'Qualification/Flow Editor Permissions',
    component: FlowEditor,
    parameters: {
      layout: 'fullscreen',
      sveltekit_experimental: {
        state: { page: { data, url, params: { id } } },
        navigation: { afterNavigate: { from: null, to: null, type: 'enter' } },
      },
    },
    beforeEach() {
      const previous = window.fetch;
      window.fetch = (input, init) => {
        const requestUrl = new URL(
          input instanceof Request ? input.url : input.toString(),
          location.href,
        );
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (requestUrl.origin === location.origin && requestUrl.pathname.startsWith('/api/')) {
          if (method !== 'GET') return Promise.resolve(new Response(null, { status: 403 }));
          if (requestUrl.pathname === `/api/flows/${id}`)
            return Promise.resolve(Response.json({ flow }));
          if (requestUrl.pathname === `/api/flows/${id}/runs`)
            return Promise.resolve(Response.json({ runs: [] }));
          if (requestUrl.pathname === '/api/builder/agents')
            return Promise.resolve(Response.json({ agents: [] }));
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        return previous(input, init);
      };
      return () => {
        window.fetch = previous;
      };
    },
  });
</script>

<Story name="View Only">
  {#snippet template()}
    <div class="h-dvh flex flex-col"><FlowEditor /></div>
  {/snippet}
</Story>

<Story
  name="Can Edit"
  parameters={{
    sveltekit_experimental: {
      state: {
        page: {
          data: {
            ...data,
            permissions: { permissions: ['flows:view', 'flows:edit'], roles: ['editor'] },
          },
          url,
          params: { id },
        },
      },
    },
  }}
>
  {#snippet template()}
    <div class="h-dvh flex flex-col"><FlowEditor /></div>
  {/snippet}
</Story>
