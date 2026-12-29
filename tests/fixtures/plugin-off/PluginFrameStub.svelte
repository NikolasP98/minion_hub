<script lang="ts">
  let {
    pluginId,
    dirty = $bindable(false),
    saving = $bindable(false),
    saveError = $bindable<string | null>(null),
    saveOk = $bindable(false),
    restartRequired = $bindable(false),
  }: {
    pluginId: string;
    dirty?: boolean;
    saving?: boolean;
    saveError?: string | null;
    saveOk?: boolean;
    restartRequired?: boolean;
  } = $props();
</script>

<iframe
  data-fixture-frame={pluginId}
  data-fixture-dirty={dirty}
  data-fixture-saving={saving}
  data-fixture-error={saveError}
  data-fixture-saved={saveOk}
  data-fixture-restart={restartRequired}
  title="Synthetic plugin frame"
  src="about:blank"
></iframe>
