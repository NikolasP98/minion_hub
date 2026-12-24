<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { ArrowLeft } from 'lucide-svelte';
  import { Button, EmptyState, iconSizes, PageHeader } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import { openAssistant } from '$lib/state/features/assistant.svelte';
  import { CustomPageClientError, sendPageCommand } from '$lib/custom-pages/client';
  import type { SavedPage } from '$lib/custom-pages/document';
  import { registerCustomPageTools, type PageDraft } from '$lib/custom-pages/tools';
  import * as m from '$lib/paraglide/messages';
  import PageRuntime from './PageRuntime.svelte';

  let { initial }: { initial: SavedPage } = $props();
  let saved = $state.raw(untrack(() => initial));
  let draft = $state.raw<PageDraft | null>(null);
  let saving = $state(false);
  let error = $state('');
  let status = $state('');
  let draftHeading = $state<HTMLElement>();
  let statusTarget = $state<HTMLElement>();
  let commit: AbortController | undefined;
  let tools: ReturnType<typeof registerCustomPageTools> | undefined;

  onMount(() => {
    const ac = new AbortController();
    tools = registerCustomPageTools(
      () => saved,
      (next) => {
        if (draft || saving) return false;
        draft = next;
        error = '';
        status = m.custom_pages_staged();
        void tick().then(() => {
          if (!ac.signal.aborted) draftHeading?.focus();
        });
        return true;
      },
      ac.signal,
    );
    return () => {
      ac.abort();
      commit?.abort();
      tools?.dispose();
    };
  });

  async function discard() {
    if (saving) return;
    draft = null;
    error = '';
    status = m.custom_pages_discarded();
    await tick();
    statusTarget?.focus();
  }

  async function apply(event: MouseEvent) {
    if (!event.isTrusted || !draft || saving) return;
    const ac = new AbortController();
    commit = ac;
    saving = true;
    error = '';
    try {
      const result = await sendPageCommand(saved.id, { kind: 'commit', ...draft }, ac.signal);
      if (ac.signal.aborted) return;
      if (result.kind !== 'committed' || result.page.id !== saved.id)
        throw new Error('unexpected commit response');
      saved = result.page;
      draft = null;
      tools?.update();
      status = m.custom_pages_applied();
      await tick();
      statusTarget?.focus();
    } catch (cause) {
      if (!ac.signal.aborted) {
        error =
          cause instanceof CustomPageClientError && cause.code === 'revision_conflict'
            ? m.custom_pages_conflict()
            : m.custom_pages_apply_failed();
        await tick();
        draftHeading?.focus();
      }
    } finally {
      if (!ac.signal.aborted) saving = false;
    }
  }
</script>

<PageShell archetype="workspace" labelledBy="custom-page-title">
  <PageHeader
    titleId="custom-page-title"
    title={saved.title}
    subtitle={m.custom_pages_version({ value: saved.revision })}
  >
    {#snippet leading()}
      <Button href="/home/pages" size="icon" variant="ghost" aria-label={m.custom_pages_title()}>
        {#snippet icon()}<ArrowLeft size={iconSizes.md} aria-hidden="true" />{/snippet}
      </Button>
    {/snippet}
    {#snippet primaryActions()}
      <Button onclick={openAssistant}>{m.custom_pages_ask()}</Button>
    {/snippet}
  </PageHeader>
  <PageBody>
    <p class="t-body" role="status" tabindex="-1" bind:this={statusTarget}>{status}</p>
    {#if draft}
      <section class="draft" aria-labelledby="custom-draft-title">
        <h2 class="t-title" id="custom-draft-title" tabindex="-1" bind:this={draftHeading}>
          {m.custom_pages_draft()}
        </h2>
        <p class="t-body">{m.custom_pages_preview_sample()}</p>
        <ul class="ports t-mono">
          {#each draft.document.components as component (component.id)}
            <li>
              {component.label} · {component.id}{#if component.kind === 'table' && component.filter}
                ← {component.filter.componentId}.value
              {:else if component.kind === 'button'}
                → {component.actionId}
              {/if}
            </li>
          {/each}
          {#each draft.document.actions as action (action.id)}
            <li>{action.id} · {action.kind} → {action.tableId}.rows</li>
          {/each}
        </ul>
        <div class="draft-actions">
          <Button variant="primary" loading={saving} onclick={apply}
            >{m.custom_pages_apply()}</Button
          >
          <Button variant="ghost" disabled={saving} onclick={() => void discard()}
            >{m.custom_pages_discard()}</Button
          >
        </div>
        {#if error}<p class="t-body failure" role="status">{error}</p>{/if}
        <PageRuntime id={saved.id} revision={draft.revision} document={draft.document} preview />
      </section>
    {/if}
    <div hidden={!!draft}>
      {#if saved.document.components.length === 0}
        <EmptyState title={m.custom_pages_blank()} description={m.custom_pages_blank_body()} />
      {:else}
        {#key saved.revision}
          <PageRuntime id={saved.id} revision={saved.revision} document={saved.document} />
        {/key}
      {/if}
    </div>
  </PageBody>
</PageShell>

<style>
  .draft {
    display: grid;
    gap: var(--space-3);
    padding: var(--space-card);
    border: 1px solid var(--color-info-border);
    border-radius: var(--radius-lg);
  }
  .draft-actions {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .ports {
    overflow-wrap: anywhere;
  }
  .failure {
    color: var(--color-danger-fg);
  }
</style>
