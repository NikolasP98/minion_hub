<script lang="ts">
  import { Button } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { createSaveStatus } from '$lib/records/save-status.svelte';
  import SaveIndicator from '$lib/records/SaveIndicator.svelte';

  interface Props {
    initialLabel: string;
    onsave: (data: { label: string }) => Promise<void> | void;
    oncancel: () => void;
  }

  let { initialLabel, onsave, oncancel }: Props = $props();

  // svelte-ignore state_referenced_locally
  let label = $state(initialLabel);

  // autosave (policy O): commit the label on native change without rewriting credentials.
  const status = createSaveStatus();
  function commit() {
    if (!label.trim()) return;
    const writer = onsave;
    const nextLabel = label.trim();
    void status.run(async () => writer({ label: nextLabel })).catch(() => {});
  }
</script>

<form
  class="space-y-3"
  onsubmit={(e) => {
    e.preventDefault();
    commit();
  }}
>
  <div>
    <label for="edit-label" class="text-xs font-medium text-muted-foreground block mb-1"
      >{m.channel_label()}</label
    >
    <input
      id="edit-label"
      type="text"
      bind:value={label}
      onchange={commit}
      required
      class="w-full bg-bg border border-border rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-focus-ring"
    />
  </div>
  <div class="flex items-center gap-2 pt-1">
    <Button type="button" variant="secondary" onclick={oncancel}>
      {m.common_close()}
    </Button>
    <SaveIndicator status={status.status} message={status.message} onRetry={status.retry} />
  </div>
</form>
