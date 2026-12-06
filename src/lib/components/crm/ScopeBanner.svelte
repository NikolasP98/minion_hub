<script lang="ts">
  import { iconSizes, Link } from '$lib/components/ui';
  import { canonicalPath } from '$lib/canonical-path';
  // Cross-module nav landing banner: when a list is scoped to one contact via
  // ?contact= (from the Connections panel count→list jump), tell the user it's
  // filtered and give a one-click Clear. ERPNext's route_options round-trip; the
  // "feels like one system" finish for §2c. Renders nothing when not scoped.
  import { page } from '$app/state';
  import { X } from 'lucide-svelte';

  let {
    name,
    contactId = null,
    noun = 'records',
  }: { name: string | null; contactId?: string | null; noun?: string } = $props();

  // Clear = same path, minus the cross-nav params.
  const clearHref = $derived.by(() => {
    const qs = new URLSearchParams(page.url.search);
    qs.delete('contact');
    qs.delete('new');
    const s = qs.toString();
    return s ? `${canonicalPath(page.url.pathname)}?${s}` : canonicalPath(page.url.pathname);
  });
</script>

{#if name}
  <div class="scope">
    <span class="lbl">Showing {noun} for</span>
    {#if contactId}
      <Link presentation="bare" class="who" href={`/crm/${contactId}`} text={name} />
    {:else}
      <span class="who">{name}</span>
    {/if}
    <Link presentation="bare" class="clear" href={clearHref} title="Clear filter"
      ><X size={iconSizes.xs} /> Clear</Link
    >
  </div>
{/if}

<style>
  .scope {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-full);
    font-size: var(--font-size-body);
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-accent) 30%, transparent);
    color: var(--color-foreground);
  }
  .lbl {
    color: var(--color-muted-foreground);
  }
  .who,
  .scope :global(.who) {
    font-weight: 600;
    color: var(--color-link);
  }
  .scope :global(a.who:hover) {
    text-decoration: underline;
  }
  .scope :global(.clear) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-0-5);
    margin-left: var(--space-1);
    padding-left: var(--space-2);
    border-left: 1px solid var(--hairline);
    color: var(--color-muted-foreground);
  }
  .scope :global(.clear:hover) {
    color: var(--color-foreground);
  }
</style>
