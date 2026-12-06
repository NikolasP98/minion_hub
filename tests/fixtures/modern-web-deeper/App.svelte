<script lang="ts">
  import { Button } from '$lib/components/ui';
  import { AppViewport } from '$lib/components/ui/foundations';
  import AiPromptInput from '$lib/components/ai/AiPromptInput.svelte';
  import ChatInput from '$lib/components/my-agent/ChatInput.svelte';
  import AiSources from '$lib/components/ai/AiSources.svelte';
  import AiToolCall from '$lib/components/ai/AiToolCall.svelte';
  import AiSteps from '$lib/components/ai/AiSteps.svelte';
  import AiConversation from '$lib/components/ai/AiConversation.svelte';
  import ChatBlocks from '$lib/chat/ChatBlocks.svelte';
  import Dialog from '$lib/components/ui/foundations/Dialog.svelte';
  import Sheet from '$lib/components/ui/foundations/Sheet.svelte';
  import FloatingAssistant from '$lib/components/layout/FloatingAssistant.svelte';
  import { submitOnEnter, submitOnModEnter } from '$lib/hotkeys';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { gw } from '$lib/state/gateway/gateway-data.svelte';
  import { userState } from '$lib/state/features/user.svelte';
  import { assistant } from '$lib/state/features/assistant.svelte';
  import { ensureAgentChat } from '$lib/state/chat/chat.svelte';
  import { skillEditorState } from '$lib/state/builder/skill-editor.svelte';
  import { workshopState, flushDbSave } from '$lib/state/workshop/workshop.svelte';
  import { hostsState } from '$lib/state/features/hosts.svelte';
  import * as m from '$lib/paraglide/messages';
  import TransportHosts from './TransportHosts.svelte';
  const params = new URLSearchParams(location.search);
  const mode = params.get('mode') ?? 'helper';
  let value = $state('');
  let open = $state(false);
  let nested = $state(false);
  let authority = $state(false);
  const record = (kind: string, value?: string) => {
    window.__deeperEvents.push({ kind, value });
  };
  const callback = (e: KeyboardEvent, context: unknown) =>
    window.__deeperEvents.push({
      kind: 'helper',
      prevented: e.defaultPrevented,
      context: !!context,
    });
  conn.connected = false;
  gw.agents = [{ id: 'fixture-agent', name: 'Synthetic agent' }];
  if (userState.allowedAgentIds !== null)
    throw new Error('Fixture requires unrestricted synthetic agent access');
  if (mode === 'dry-run') {
    skillEditorState.chapters = [
      {
        id: 'fixture-chapter',
        name: 'Synthetic chapter',
        description: '',
        guide: '',
        context: '',
        outputDef: '',
        positionX: 0,
        positionY: 0,
      },
    ];
    skillEditorState.chapterEdges = [];
    skillEditorState.chapterToolMap = {};
    skillEditorState.description = '';
  }
  if (mode.startsWith('pinboard')) {
    hostsState.activeHostId = 'fixture-host';
    localStorage.removeItem('workshop:autosave:fixture-host:elements');
    workshopState.elements = {
      'fixture-board': {
        instanceId: 'fixture-board',
        type: 'pinboard',
        position: { x: 0, y: 0 },
        label: 'Synthetic board',
        pinboardItems: mode.endsWith('comment')
          ? [
              {
                id: 'fixture-pin',
                content: 'Synthetic pin',
                pinnedBy: 'user',
                pinnedAt: 1,
                upvotes: [],
                downvotes: [],
                comments: [],
              },
            ]
          : [],
      },
    };
  }
  const turn = {
    role: 'assistant' as const,
    content: [
      { type: 'thinking', thinking: 'Synthetic reasoning' },
      { type: 'tool_use', id: 'fixture-web', name: 'web_search', input: { query: 'synthetic' } },
      { type: 'text', text: 'Synthetic answer' },
    ],
  };
  const toolResult = JSON.stringify([
    { url: 'https://example.test/evidence', title: 'Synthetic source' },
  ]);
  if (mode === 'transcript')
    ensureAgentChat('fixture-agent').messages = [
      turn,
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'fixture-web', content: toolResult }],
      },
    ];
  window.__deeperFixture = {
    open: (v) => (open = v),
    nested: (v) => (nested = v),
    authority: (v) => (authority = v),
    assistant: (v) => (assistant.open = v),
    snapshot: () => ({
      pins: workshopState.elements['fixture-board']?.pinboardItems ?? [],
      saved: localStorage.getItem('workshop:autosave:fixture-host:elements'),
      dryRun: skillEditorState.dryRun,
    }),
    flush: flushDbSave,
    labels: {
      blanks: m.crm_blanks_title(),
      pinAdd: m.pinboard_addPlaceholder(),
      comment: m.pinboard_commentPlaceholder(),
      commentButton: m.pinboard_addComment(),
    },
  };
</script>

<svelte:document
  onkeydown={(e) => {
    if (e.key === 'Enter' && (e.target as HTMLElement)?.id === 'helper') record('bubble');
  }}
/>
<AppViewport density={params.get('density') === 'comfortable' ? 'comfortable' : 'compact'}>
  <main style="padding:var(--space-4);min-width:0;width:100%">
    <h1 class="t-heading">Synthetic interaction contracts</h1>
    <Button id="outside">Outside action</Button><Button id="redirect">Focus redirect target</Button>
    {#if mode === 'helper' || mode === 'mod'}
      <div>
        <label for="helper">Shared compose input</label><textarea
          id="helper"
          {@attach mode === 'mod' ? submitOnModEnter(callback) : submitOnEnter(callback)}
        ></textarea>
      </div>
    {:else if mode === 'native'}<form
        onsubmit={(e) => {
          e.preventDefault();
          record('native');
        }}
      >
        <label for="native">Native input</label><input id="native" /><button type="submit"
          >Submit</button
        >
      </form>
    {:else if mode.startsWith('chat')}<ChatInput
        bind:value
        onsubmit={(text, kind) => record(kind, text)}
      />
    {:else if mode.startsWith('prompt')}<AiPromptInput
        bind:value
        status={mode === 'prompt-streaming' ? 'streaming' : 'idle'}
        onsubmit={(text) => record('prompt', text)}
        onstop={() => record('stop')}
        onkeydown={mode === 'prompt-parent'
          ? (e) => {
              if (e.key === 'Enter') {
                record('parent');
                e.preventDefault();
              }
            }
          : undefined}
      />
    {:else if mode === 'disclosures' || mode === 'no-detail'}
      <div id="sources">
        <AiSources
          sources={[
            { url: 'https://example.test/source', title: 'Synthetic source', host: 'example.test' },
          ]}
        />
      </div>
      <div id="tool">
        <AiToolCall
          name="Synthetic tool"
          input={mode === 'no-detail' ? undefined : 'Synthetic arguments'}
          status="success"
        />
      </div>
      <div id="steps">
        <AiSteps steps={[{ kind: 'tool', name: 'Synthetic tool', status: 'success' }]}
          ><p>Synthetic detail</p></AiSteps
        >
      </div>
      <Button id="touch-reference">Reference control</Button>
    {:else if mode === 'transcript'}
      <div id="conversation" style="height:400px;display:flex">
        <AiConversation
          ><ChatBlocks
            message={turn}
            toolResults={{ 'fixture-web': { content: toolResult, isError: false } }}
          /></AiConversation
        >
      </div>
      <FloatingAssistant />
    {:else if mode.startsWith('escape')}
      <Button id="open-modal" onclick={() => (open = true)}>Open ordinary dialog</Button>
      <Button id="open-authority" onclick={() => (authority = true)}>Open authority</Button>
      {#snippet fields()}<label for="dialog-field">Dialog field</label><input
          id="dialog-field"
        /><Button id="open-nested" onclick={() => (nested = true)}>Open nested</Button><Button
          id="close-modal"
          onclick={() => (open = false)}>Close ordinary</Button
        >{/snippet}
      {#if mode === 'escape-sheet'}<Sheet bind:open title="Synthetic sheet" guardDismiss={false}
          >{@render fields()}</Sheet
        >
      {:else}<Dialog
          bind:open
          title="Synthetic ordinary dialog"
          guardDismiss={mode === 'escape-dirty'}>{@render fields()}</Dialog
        >{/if}
      <Dialog bind:open={nested} title="Synthetic nested dialog" guardDismiss={false}
        ><label for="nested-field">Nested field</label><input id="nested-field" /></Dialog
      >
      <Dialog
        bind:open={authority}
        class="authority-change-dialog"
        title="Synthetic authority"
        guardDismiss={false}><input aria-label="Authority field" /></Dialog
      >
      <FloatingAssistant />
    {:else}<TransportHosts {mode} />{/if}
  </main></AppViewport
>
