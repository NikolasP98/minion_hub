<script lang="ts">
  // Pulse settings: enable, briefing time, locale, delivery channel, watch toggles.
  // auto_approve graduation switches are scaffold-only in slice 1 — see below.
  import type { PageData } from './$types';
  import { invalidate } from '$app/navigation';
  import { PageHeader, Button, Select, Toggle, TimeInput } from '$lib/components/ui';
  import { jsonMutation, mutationErrorMessage } from '$lib/api/json-mutation';
  import * as m from '$lib/paraglide/messages';
  import { isChannelOff } from '$lib/state/plugin-nav.svelte';

  let { data }: { data: PageData } = $props();

  const LOCALES = [
    { value: 'en', label: 'English' },
    { value: 'es', label: 'Español' },
  ];
  const CHANNELS = [
    { value: 'whatsapp', label: 'WhatsApp' },
    { value: 'telegram', label: 'Telegram' },
    { value: 'email', label: 'Email' },
  ];
  const availableChannels = $derived(CHANNELS.filter(({ value }) => !isChannelOff(value)));

  // svelte-ignore state_referenced_locally -- seeding editable form state once from the load prop
  let enabled = $state(data.settings.enabled);
  // svelte-ignore state_referenced_locally
  let briefingTime = $state(data.settings.briefingTime);
  // svelte-ignore state_referenced_locally
  let locale = $state(data.settings.locale);
  let pickedChannel = $state<string | null>(null);
  // svelte-ignore state_referenced_locally
  let watchEmail = $state(data.settings.watch.email);
  // svelte-ignore state_referenced_locally
  let watchWhatsapp = $state(data.settings.watch.whatsapp);
  // svelte-ignore state_referenced_locally
  let watchCalendar = $state(data.settings.watch.calendar);

  let err = $state('');
  let busy = $state(false);
  const visibleChoice = $derived(
    [pickedChannel, ...data.settings.channels].find((item) => item && !isChannelOff(item)) ??
      availableChannels[0]?.value ??
      '',
  );

  async function save() {
    err = '';
    busy = true;
    try {
      await jsonMutation({
        input: '/api/pulse/settings',
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            enabled,
            briefingTime,
            locale,
            channels:
              pickedChannel && !isChannelOff(pickedChannel)
                ? [...new Set([pickedChannel, ...data.settings.channels.filter(isChannelOff)])]
                : data.settings.channels.length
                  ? data.settings.channels
                  : visibleChoice
                    ? [visibleChoice]
                    : [],
            watch: {
              email: watchEmail,
              whatsapp: isChannelOff('whatsapp') ? data.settings.watch.whatsapp : watchWhatsapp,
              calendar: watchCalendar,
            },
          }),
        },
        onSuccess: async () => {
          await invalidate('settings:pulse');
        },
      });
    } catch (error) {
      err = mutationErrorMessage(error, m.common_error());
    } finally {
      busy = false;
    }
  }
</script>

<PageHeader title={m.pulse_title()} subtitle={m.pulse_subtitle()} />

<div class="wrap">
  <div class="card">
    <Toggle
      bind:checked={enabled}
      label={m.pulse_enable()}
      description={m.pulse_enableDescription()}
    />

    <div class="grid">
      <label class="field">
        <span class="field-label">{m.pulse_briefingTime()}</span>
        <TimeInput
          ariaLabel={m.pulse_briefingTime()}
          presentation="bare"
          class="inp"
          bind:value={briefingTime}
        />
      </label>
      <label class="field">
        <span class="field-label">{m.pulse_locale()}</span>
        <Select ariaLabel={m.pulse_locale()} size="sm" bind:value={locale} options={LOCALES} />
      </label>
      <label class="field">
        <span class="field-label">{m.pulse_channel()}</span>
        <Select
          ariaLabel={m.pulse_channel()}
          size="sm"
          value={visibleChoice}
          options={availableChannels}
          onchange={(value) => {
            if (typeof value === 'string') pickedChannel = value;
          }}
        />
      </label>
    </div>

    <h3>{m.pulse_watchHeading()}</h3>
    <div class="watch-row">
      <Toggle bind:checked={watchEmail} label={m.pulse_watchEmail()} />
      {#if !isChannelOff('whatsapp')}
        <Toggle bind:checked={watchWhatsapp} label={m.pulse_watchWhatsapp()} />
      {/if}
      <Toggle bind:checked={watchCalendar} label={m.pulse_watchCalendar()} />
    </div>

    <h3>{m.pulse_autoApprove()}</h3>
    <!-- ponytail: auto_approve is scaffold only — graduation ramp (per-kind auto-execute) is slice 2 -->
    <p class="hint">{m.pulse_autoApproveHint()}</p>
    <div class="watch-row">
      <Toggle checked={false} disabled label={m.pulse_reminders()} />
      <Toggle checked={false} disabled label={m.pulse_calendarEvents()} />
    </div>

    {#if err}<p class="err">{err}</p>{/if}
    <div class="actions">
      <Button onclick={save} disabled={busy} loading={busy}>{m.common_save()}</Button>
    </div>
  </div>
</div>

<style>
  .wrap {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4) var(--space-page-gutter, 16px);
    max-width: calc(720px + var(--space-page-gutter, 16px) + var(--space-page-gutter, 16px));
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4) var(--space-4);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    background: var(--color-surface-1);
  }
  .card h3 {
    margin: 0;
    font-size: var(--font-size-page-title);
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr 1fr;
    gap: var(--space-2);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-field-gap, 8px);
  }
  .field-label {
    font-size: var(--font-size-body);
    color: var(--color-text-secondary);
  }
  .wrap :global(.inp[data-component='time-input']) {
    padding: var(--space-2) var(--space-2);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    font-size: var(--font-size-body);
  }
  .watch-row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
  .hint {
    margin: 0;
    font-size: var(--font-size-caption);
    color: var(--color-text-tertiary);
  }
  .actions {
    display: flex;
    gap: var(--space-2);
  }
  .err {
    color: var(--color-danger-fg);
    font-size: var(--font-size-body);
  }
  @media (max-width: 767.98px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
