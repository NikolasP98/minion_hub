<script lang="ts">
  import { untrack } from 'svelte';
  import { iconSizes, Button } from '$lib/components/ui';

  import { invalidate } from '$app/navigation';
  import * as m from '$lib/paraglide/messages';
  import { Check, Sparkles } from 'lucide-svelte';
  import {
    FUNNEL_ORDER,
    funnelStageColor,
    funnelStageIndex,
    readFunnelMeta,
    effectiveFunnelStage,
    maxFunnelStage,
    type FunnelStage,
  } from './crm-funnel';
  import { funnelStageLabel } from './crm-i18n';
  import { hasFeature, isPremiumResponse } from '$lib/access/premium';
  import { toastError } from '$lib/state/ui/toast.svelte';

  let {
    contactId,
    customFields,
    inbound,
    financeFloor = null,
    canAnalyzeFunnel = true,
    analysisScope,
  }: {
    contactId: string;
    customFields: Record<string, unknown> | null;
    inbound: number;
    financeFloor?: FunnelStage | null;
    canAnalyzeFunnel?: boolean;
    analysisScope?: string;
  } = $props();

  const meta = $derived(readFunnelMeta(customFields));
  // Chat-derived stage, advanced by the finance floor (real purchases beat
  // sentiment). Read-time only — never persisted, so it stays decoupled.
  const chatStage = $derived(effectiveFunnelStage(customFields, { inbound }));
  const current = $derived(maxFunnelStage(chatStage, financeFloor));
  const curIdx = $derived(current ? funnelStageIndex(current) : -1);
  const overridden = $derived(meta ? !meta.auto : false);
  // True when billing pushed the contact past whatever chat/sentiment found.
  const byBilling = $derived(
    !!financeFloor &&
      current === financeFloor &&
      (!chatStage || funnelStageIndex(financeFloor) > funnelStageIndex(chatStage)),
  );

  // Spec 043: the funnel analysis is a model call; without `ai` no button and no auto-run.
  const aiEnabled = $derived(hasFeature('ai'));

  let busy = $state(false);
  let analysisRequest = $state.raw<AbortController>();
  const analyzing = $derived(analysisRequest !== undefined);
  const scope = $derived(JSON.stringify([contactId, analysisScope, canAnalyzeFunnel, aiEnabled]));
  // A suggestion the agent returned but did NOT apply (because a human pinned
  // the stage). Surfaced as a hint so the override stays in control.
  let preview = $state.raw<{
    scope: string;
    stage: FunnelStage;
    reason: string;
    confidence: number;
  }>();
  const suggestion = $derived(preview?.scope === scope ? preview : undefined);
  $effect.pre(() => {
    void scope;
    preview = undefined;
    return () => {
      untrack(() => analysisRequest?.abort());
      analysisRequest = undefined;
    };
  });

  async function setStage(stage: FunnelStage) {
    if (busy || stage === current) return;
    busy = true;
    try {
      const res = await fetch(`/api/crm/contacts/${contactId}/funnel`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage }),
      });
      if (res.ok) {
        preview = undefined;
        await invalidate('crm:contact');
      }
    } finally {
      busy = false;
    }
  }

  async function analyze() {
    if (analyzing || !aiEnabled || !canAnalyzeFunnel) return;
    const request = new AbortController();
    const capturedScope = scope;
    analysisRequest = request;
    const current = () =>
      analysisRequest === request && !request.signal.aborted && scope === capturedScope;
    try {
      const res = await fetch(`/api/crm/contacts/${contactId}/funnel/analyze`, {
        method: 'POST',
        signal: request.signal,
      });
      if (!current() || (await isPremiumResponse(res)) || !current()) return;
      if (!res.ok) {
        toastError(res.status === 403 ? m.crm_ai_no_permission() : m.crm_ai_failed());
        return;
      }
      const r = await res.json();
      if (!current()) return;
      if (r.applied) {
        preview = undefined;
        await invalidate('crm:contact');
      } else if (r.stage && funnelStageIndex(r.stage) > curIdx) {
        // Not applied (a human pinned the stage) but the agent sees the
        // contact further along — surface it as a non-destructive hint.
        preview = {
          scope: capturedScope,
          stage: r.stage,
          reason: r.reason ?? '',
          confidence: r.confidence ?? 0,
        };
      }
    } catch {
      if (current()) toastError(m.crm_ai_failed());
    } finally {
      if (analysisRequest === request) analysisRequest = undefined;
    }
  }

  // One-time auto-analysis on first view: only when the contact has inbound
  // messages and has NEVER been analyzed (no stored funnel blob). Guarded so it
  // never re-fires within the session even if the call fails.
  let autoTried = $state(false);
  $effect(() => {
    if (aiEnabled && canAnalyzeFunnel && !autoTried && !meta && inbound > 0 && !analyzing) {
      autoTried = true;
      analyze();
    }
  });
</script>

<section class="card">
  <header class="card-h">
    <span>{m.crm_funnel_title()}</span>
    {#if aiEnabled && canAnalyzeFunnel}
      <Button
        class="reanalyze"
        onclick={analyze}
        disabled={analyzing || busy}
        loading={analyzing}
        title={m.crm_funnel_analyze()}
      >
        <Sparkles size={iconSizes.sm} />
        <span>{analyzing ? m.crm_funnel_analyzing() : m.crm_funnel_analyze()}</span>
      </Button>
    {/if}
  </header>

  <div class="funnel" class:busy>
    {#each FUNNEL_ORDER as id, i (id)}
      {@const reached = curIdx >= 0 && i <= curIdx}
      {@const isCurrent = i === curIdx}
      <Button
        class="row {reached ? 'reached' : ''} {isCurrent ? 'current' : ''}"
        style={`--c: ${funnelStageColor(id)}`}
        onclick={() => setStage(id)}
        disabled={busy}
        aria-current={isCurrent ? 'step' : undefined}
        title={m.crm_funnel_set_to({ stage: funnelStageLabel(id) })}
      >
        <span class="track">
          <span class="band" style:width={`${100 - i * 13}%`}></span>
        </span>
        <span class="label">
          <span class="chk-slot">
            {#if reached && !isCurrent}<Check size={iconSizes.sm} class="chk" />{/if}
          </span>
          <span class="name">{funnelStageLabel(id)}</span>
          {#if isCurrent}
            <span class="now">◀ {m.crm_funnel_now()}</span>
          {/if}
        </span>
      </Button>
    {/each}
  </div>

  <footer class="foot">
    {#if current}
      <span class="cur-line">
        {m.crm_funnel_current()}
        <strong
          style:color={`color-mix(in srgb, ${funnelStageColor(current)} 60%, var(--color-foreground))`}
          >{funnelStageLabel(current)}</strong
        >
        {#if overridden}<span class="badge">{m.crm_funnel_pinned()}</span>{/if}
      </span>
      {#if byBilling}
        <span class="reason">{m.crm_funnel_by_billing()}</span>
      {:else if meta?.reason}
        <span class="reason">{meta.reason}</span>
      {/if}
    {:else}
      <span class="reason">{m.crm_funnel_none()}</span>
    {/if}

    {#if suggestion}
      <Button
        class="suggest"
        onclick={() => suggestion && setStage(suggestion.stage)}
        disabled={busy}
      >
        <Sparkles size={iconSizes.xs} />
        {m.crm_funnel_suggested({ stage: funnelStageLabel(suggestion.stage) })}
        {#if suggestion.reason}<span class="suggest-why">— {suggestion.reason}</span>{/if}
      </Button>
    {/if}
  </footer>
</section>

<style>
  .card {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    background: var(--color-card);
    padding: var(--space-3) var(--space-4);
  }
  .card-h {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    font-size: var(--font-size-caption);
    font-weight: 600;
    color: var(--color-muted-foreground);
    text-transform: uppercase;
    letter-spacing: 0.03em;
    margin-bottom: var(--space-3);
  }
  .card :global(.reanalyze) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--font-size-caption);
    font-weight: 500;
    text-transform: none;
    letter-spacing: 0;
    color: var(--color-link);
    padding: var(--space-0-5) var(--space-2);
    border-radius: var(--radius-md);
  }
  .card :global(.reanalyze > span) {
    gap: var(--space-1);
  }
  .card :global(.reanalyze):hover {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
  .card :global(.reanalyze):disabled {
    opacity: 0.6;
  }

  .funnel {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .funnel.busy {
    opacity: 0.7;
    pointer-events: none;
  }
  .funnel :global(.row) {
    width: 100%;
    text-align: left;
    border-radius: var(--radius-md);
    padding: var(--space-0-5) var(--space-1);
  }
  .funnel :global(.row > span) {
    display: grid;
    width: 100%;
    /* minmax(0,…) lets the label column shrink — without it the current row's
       extra "◀ now" marker overflows the card edge (grid min-content floor). */
    grid-template-columns: 9rem minmax(0, 1fr);
    align-items: center;
    gap: var(--space-3);
  }
  .funnel :global(.row):hover {
    background: color-mix(in srgb, var(--color-foreground) 4%, transparent);
  }
  .track {
    display: flex;
    justify-content: center;
    height: 1.6rem;
  }
  .band {
    height: 100%;
    border-radius: var(--radius-sm);
    background: var(--color-bg3);
    border: 1px solid var(--hairline);
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard);
  }
  /* reached bands are filled with the stage colour */
  .funnel :global(.row.reached .band) {
    background: color-mix(in srgb, var(--c) 22%, transparent);
    border-color: color-mix(in srgb, var(--c) 45%, transparent);
  }
  .funnel :global(.row.current .band) {
    background: color-mix(in srgb, var(--c) 38%, transparent);
    border-color: var(--c);
    box-shadow: var(--shadow-elevation-2);
  }
  .label {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    font-size: var(--font-size-body);
  }
  /* fixed slot so every stage's checkmark aligns vertically, left of the title */
  .chk-slot {
    display: grid;
    place-items: center;
    width: 0.9rem;
  }
  .name {
    color: var(--color-muted-foreground);
    font-weight: 500;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .funnel :global(.row.reached .name) {
    color: var(--color-foreground);
  }
  /* stage colour mixed toward the text colour: the raw stage hue fails 4.5:1 on its tint */
  .funnel :global(.row.current .name) {
    color: color-mix(in srgb, var(--c) 60%, var(--color-foreground));
    font-weight: 700;
  }
  .now {
    flex: none;
    margin-left: auto;
    white-space: nowrap;
    font-size: var(--font-size-caption);
    font-weight: 600;
    color: color-mix(in srgb, var(--c) 60%, var(--color-foreground));
  }
  :global(.row .chk) {
    color: color-mix(in srgb, var(--c) 80%, var(--color-foreground));
  }

  .foot {
    margin-top: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .cur-line {
    font-size: var(--font-size-body);
    color: var(--color-muted-foreground);
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .badge {
    font-size: var(--font-size-telemetry);
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    padding: var(--space-0) var(--space-1);
    border-radius: var(--radius-xs, 4px);
    color: var(--color-muted-foreground);
    background: color-mix(in srgb, var(--color-foreground) 6%, transparent);
  }
  .reason {
    font-size: var(--font-size-caption);
    color: var(--color-muted-foreground);
    line-height: 1.35;
  }
  .card :global(.suggest) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    text-align: left;
    font-size: var(--font-size-caption);
    color: var(--color-link);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
    border: 1px dashed color-mix(in srgb, var(--color-accent) 35%, transparent);
  }
  .card :global(.suggest > span) {
    gap: var(--space-1);
  }
  .card :global(.suggest):hover {
    background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  }
  .suggest-why {
    color: var(--color-muted-foreground);
  }
</style>
