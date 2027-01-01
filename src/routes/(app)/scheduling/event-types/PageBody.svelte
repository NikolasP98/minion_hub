<script lang="ts">
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import { Sparkles, Plus, Trash2, Pencil, CalendarPlus } from 'lucide-svelte';
  import { goto, invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import { onDestroy, tick } from 'svelte';
  import { tryUseActions } from '$lib/services/actions/context';
  import { checkedRefresh } from '$lib/services/actions/refresh';
  import CollectionMutationNotice from '$lib/components/scheduling/CollectionMutationNotice.svelte';
  import { createCollectionMutations } from '$lib/components/scheduling/collection-mutations.svelte';
  import { PageHeader, Card, Button, Badge, iconSizes } from '$lib/components/ui';
  import CollectionState from '$lib/components/data-view/CollectionState.svelte';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import * as m from '$lib/paraglide/messages';
  import EventTypeEditor from '$lib/components/scheduling/EventTypeEditor.svelte';
  import { canAct } from '$lib/access/can.svelte';
  import { buildServiceRows } from '$lib/components/scheduling/service-rows';

  type PageData = Granted<LoadedPageData['scheduling']>;
  let { data }: { data: PageData } = $props();

  // 'new' | eventTypeId | null; `preset` seeds the editor for a dormant catalog service.
  let editing = $state<string | null>(null);
  let preset = $state<{ title: string; productId: string } | null>(null);

  const resourceOpts = $derived(
    data.resources.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      email: r.email,
      active: r.active,
    })),
  );
  const rows = $derived(buildServiceRows(data.services, data.eventTypes));
  const canEdit = $derived(canAct('scheduling', 'manage') && canAct('scheduling', 'edit'));
  const canDelete = $derived(canAct('scheduling', 'manage') && canAct('scheduling', 'delete'));
  const actions = tryUseActions();
  const scope = () =>
    JSON.stringify([page.data.activeOrgId, page.data.user?.id, actions?.scopeVersion]);
  let editorScope = scope();
  const mutations = createCollectionMutations({
    id: 'scheduling.event-types',
    runtime: actions,
    scope,
    refresh: async () => {
      await checkedRefresh(
        () => invalidate('scheduling:data'),
        () => page,
      );
      await tick();
    },
    reconcile: (intent) =>
      intent.kind === 'delete' && !data.eventTypes.some((item) => item.id === intent.id)
        ? 'absent'
        : 'present',
    committed: () => {},
    rejectionMessage: () => m.sched_mutation_rejected(),
  });
  $effect(() => {
    const current = scope();
    mutations.syncScope();
    if (current !== editorScope) {
      editorScope = current;
      close();
    }
  });
  onDestroy(() => mutations.dispose());

  function enable(service: { id: string; name: string }) {
    if (!canEdit || mutations.locked) return;
    preset = { title: service.name, productId: service.id };
    editing = 'new';
  }
  function close() {
    editing = null;
    preset = null;
  }

  function editorModel(id: string) {
    const et = data.eventTypes.find((e) => e.id === id);
    if (!et) return null;
    return {
      id: et.id,
      updatedAt: et.updatedAt,
      slug: et.slug,
      title: et.title,
      description: et.description,
      length: et.length,
      slotInterval: et.slotInterval,
      beforeBuffer: et.beforeBuffer,
      afterBuffer: et.afterBuffer,
      minimumBookingNotice: et.minimumBookingNotice,
      periodDays: et.periodDays,
      schedulingType: et.schedulingType,
      useCustomSchedule: et.useCustomSchedule,
      scheduleRules:
        (et.scheduleRules as Array<{ days: number[]; startTime: string; endTime: string }>) ?? [],
      requiresConfirmation: et.requiresConfirmation,
      public: et.public,
      productId: et.productId,
      resourceIds: et.resourceIds,
      kindId: et.kindId ?? null,
    };
  }

  async function onsaved() {
    close();
    await invalidate('scheduling:data');
  }
  async function remove(id: string) {
    if (!canDelete || mutations.locked || editing !== null) return;
    await mutations.execute({ kind: 'delete', id }, (signal) =>
      fetch(`/api/scheduling/event-types/${encodeURIComponent(id)}`, { method: 'DELETE', signal }),
    );
  }
</script>

<svelte:head><title>{m.sched_eventTypes_title()} · {m.nav_scheduling()}</title></svelte:head>

<PageShell
  archetype="collection"
  scroll="region"
  labelledBy="scheduling-event-types-title"
  class="scheduling-event-types-surface"
>
  <PageHeader
    documentTitle={false}
    titleId="scheduling-event-types-title"
    title={m.sched_eventTypes_title()}
    subtitle={m.sched_dashboard_subtitle()}
  >
    {#snippet leading()}
      <Sparkles size={iconSizes.md} class="text-link shrink-0" />
    {/snippet}
    {#snippet actions()}
      <Button
        size="sm"
        disabled={!canEdit || mutations.locked}
        title={canEdit ? undefined : m.no_permission()}
        onclick={() => {
          if (!canEdit || mutations.locked) return;
          // Spec 2026-10-10-hub-catalog-service-unification §Slice 3 D7: a
          // new service is always created from the catalog — its own create
          // flow configures the scheduling row via scheduling-catalog-sync.ts.
          // There is no longer a standalone "blank event type" path here.
          void goto('/pos/catalog/new');
        }}><Plus size={iconSizes.sm} /> {m.sched_eventType_new()}</Button
      >
    {/snippet}
  </PageHeader>

  <PageBody padding="compact" scroll="region" class="flex flex-col gap-3">
    <CollectionMutationNotice
      issue={mutations.issue}
      busy={mutations.busy}
      canRefresh={mutations.canRefresh}
      onrefresh={() => mutations.refresh()}
    />
    {#if editing === 'new'}
      <Card padding="lg">
        <EventTypeEditor
          {preset}
          resources={resourceOpts}
          products={data.services}
          kinds={data.kinds}
          tags={data.tags}
          {onsaved}
          oncancel={close}
        />
      </Card>
    {/if}

    {#if rows.length === 0 && editing !== 'new'}
      <CollectionState state="empty" message={m.sched_empty_eventTypes()}>
        {#snippet createAction()}
          <Button
            variant="primary"
            size="sm"
            disabled={!canEdit || mutations.locked}
            title={canEdit ? undefined : m.no_permission()}
            onclick={() => {
              if (canEdit && !mutations.locked) void goto('/pos/catalog/new');
            }}><Plus size={iconSizes.sm} /> {m.sched_eventType_new()}</Button
          >
        {/snippet}
      </CollectionState>
    {:else}
      <p class="t-caption">{m.sched_service_dormant_help()}</p>
      {#each rows as row (row.key)}
        {@const et = row.eventType}
        <Card padding="md" class={et ? '' : 'service-dormant'}>
          {#if et && editing === et.id}
            <EventTypeEditor
              eventType={editorModel(et.id)}
              resources={resourceOpts}
              products={data.services}
              kinds={data.kinds}
              tags={data.tags}
              tagIds={data.eventTypeTags[et.id] ?? []}
              {onsaved}
              oncancel={close}
            />
          {:else if et}
            <div class="flex items-center gap-3">
              <div class="flex-1 min-w-0">
                <div class="font-medium truncate">
                  {et.title}
                  <Badge variant="semantic" value="success" size="sm"
                    >{m.sched_service_configured()}</Badge
                  >
                  {#if !row.service}<Badge>{m.sched_service_unlinked()}</Badge>{/if}
                  {#if !et.public}<Badge>{m.sched_et_private()}</Badge>{/if}
                  {#if !et.active}<Badge>{m.sched_et_inactive()}</Badge>{/if}
                </div>
                <div class="t-caption truncate">
                  /{et.slug} · {et.length}m · {et.resourceIds.length}
                  {m.sched_nav_resources()}
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                class="icon-btn"
                disabled={!canEdit || mutations.locked}
                title={canEdit ? undefined : m.no_permission()}
                onclick={() => {
                  if (canEdit && !mutations.locked) editing = et.id;
                }}
                aria-label={m.sched_save()}
              >
                <Pencil size={iconSizes.sm} />
              </Button>
              {#if canDelete}
                <Button
                  variant="ghost"
                  size="sm"
                  class="icon-btn del"
                  onclick={() => remove(et.id)}
                  disabled={mutations.locked || editing !== null}
                  aria-busy={mutations.busy}
                  aria-label={m.verb_delete()}
                >
                  <Trash2 size={iconSizes.sm} />
                </Button>
              {/if}
            </div>
          {:else if row.service}
            <div class="flex items-center gap-3">
              <div class="flex-1 min-w-0">
                <div class="font-medium truncate">
                  {row.title}
                  <Badge>{m.sched_service_dormant()}</Badge>
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={!canEdit || mutations.locked}
                title={canEdit ? undefined : m.no_permission()}
                onclick={() => enable(row.service!)}
              >
                <CalendarPlus size={iconSizes.sm} />
                {m.sched_service_enable()}
              </Button>
            </div>
          {/if}
        </Card>
      {/each}
    {/if}
  </PageBody>
</PageShell>

<style>
  :global(.scheduling-event-types-surface .service-dormant) {
    color: var(--color-text-tertiary);
    background: var(--color-surface-1);
  }
</style>
