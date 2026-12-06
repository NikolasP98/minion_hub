<!--
  Spec 139 §7: the reminders test list. While it holds phones, the reminders module messages only
  them (the server enforces it at the send). Saved on an explicit verb, not on idle: a half-typed
  phone is not a valid list, and this setting decides who receives messages.
-->
<script lang="ts">
  import { tick } from 'svelte';
  import { Textarea } from '@minion-stack/ui';
  import { Button } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';

  const MAX = 20;

  let {
    phones,
    onsave,
  }: {
    /** The saved list (digits only), or null when test mode is off. */
    phones: string[] | null;
    /** Persist the list; an empty list turns test mode off. */
    onsave: (list: string[]) => Promise<void>;
  } = $props();

  const saved = $derived((phones ?? []).join('\n'));
  let draft = $state<string | null>(null);
  let saving = $state(false);
  const text = $derived(draft ?? saved);

  const entries = $derived(
    text
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const error = $derived.by(() => {
    const bad = entries.find((e) => {
      const n = e.replace(/\D/g, '').length;
      return n < 8 || n > 15;
    });
    if (bad) return m.sched_rem_test_invalid({ phone: bad });
    if (entries.length > MAX) return m.sched_rem_test_too_many({ max: MAX });
    return undefined;
  });
  const dirty = $derived(draft !== null && draft.trim() !== saved);

  async function save() {
    if (error || !dirty) return;
    saving = true;
    try {
      await onsave(entries);
      draft = null;
      // Save disables itself once nothing changed; keep keyboard focus in the field, not on <body>.
      await tick();
      const a = document.activeElement as HTMLButtonElement | null;
      if (!a || a === document.body || a.disabled)
        document.getElementById('sched-rem-test-phones')?.focus();
    } catch {
      // The page's SaveIndicator reports the failure; the draft stays for a retry.
    } finally {
      saving = false;
    }
  }
</script>

<div class="test-phones">
  <Textarea
    id="sched-rem-test-phones"
    label={m.sched_rem_test_label()}
    helper={error ? undefined : m.sched_rem_test_help()}
    {error}
    rows={3}
    value={text}
    oninput={(e: Event) => (draft = (e.currentTarget as HTMLTextAreaElement).value)}
  />
  <div class="actions">
    <Button
      variant="outline"
      size="sm"
      type="button"
      loading={saving}
      disabled={!dirty || !!error}
      onclick={save}>{m.sched_rem_test_save()}</Button
    >
  </div>
</div>

<style>
  .test-phones {
    display: flex;
    flex-direction: column;
    gap: var(--space-field-gap);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
  }
</style>
