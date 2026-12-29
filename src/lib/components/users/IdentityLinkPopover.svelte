<script lang="ts">
  import { isChannelOff } from '$lib/state/plugin-nav.svelte';
  import * as m from '$lib/paraglide/messages';
  import { toastError } from '$lib/state/ui/toast.svelte';
  import { Button, Select } from '$lib/components/ui';

  let {
    userId,
    onCancel,
    onLinked,
  }: { userId: string; onCancel: () => void; onLinked: () => void } = $props();

  const CHANNELS = ['whatsapp', 'telegram', 'discord', 'email'] as const;
  let tab = $state<'manual' | 'verify'>('manual');
  const channels = $derived(CHANNELS.filter((candidate) => !isChannelOff(candidate)));
  let channel = $state<string>('');
  $effect(() => {
    if (!channels.some((candidate) => candidate === channel)) channel = channels[0] ?? '';
  });
  $effect(() => {
    if (channel) {
      requestId = null;
      code = '';
    }
  });
  let channelUserId = $state('');
  let displayName = $state('');
  let busy = $state(false);

  let requestId = $state<string | null>(null);
  let code = $state('');

  async function attachManual() {
    if (!channel || isChannelOff(channel)) return;
    busy = true;
    try {
      const res = await fetch(`/api/users/${userId}/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel, channelUserId, displayName }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toastError((d as { message?: string }).message ?? `HTTP ${res.status}`);
        return;
      }
      onLinked();
    } finally {
      busy = false;
    }
  }

  async function sendCode() {
    if (!channel || isChannelOff(channel)) return;
    const requestedChannel = channel;
    busy = true;
    try {
      const res = await fetch(`/api/users/${userId}/identities/verify-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel, channelUserId }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toastError((d as { message?: string }).message ?? `HTTP ${res.status}`);
        return;
      }
      const data = (await res.json()) as { requestId: string };
      if (channel === requestedChannel && !isChannelOff(channel)) requestId = data.requestId;
    } finally {
      busy = false;
    }
  }

  async function confirmCode() {
    if (!requestId || isChannelOff(channel)) return;
    busy = true;
    try {
      const res = await fetch(`/api/users/${userId}/identities/verify-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, code }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toastError((d as { message?: string }).message ?? `HTTP ${res.status}`);
        return;
      }
      onLinked();
    } finally {
      busy = false;
    }
  }
</script>

<div class="bg-card border border-border rounded-md p-3 w-80 shadow-lg space-y-2">
  <div class="flex gap-2 text-[length:var(--font-size-telemetry)] uppercase tracking-wider">
    <Button
      variant="ghost"
      size="xs"
      class="px-2 py-1 rounded {tab === 'manual'
        ? 'bg-accent text-accent-foreground'
        : 'text-muted'}"
      onclick={() => (tab = 'manual')}>{m.usersui_manual()}</Button
    >
    <Button
      variant="ghost"
      size="xs"
      class="px-2 py-1 rounded {tab === 'verify'
        ? 'bg-accent text-accent-foreground'
        : 'text-muted'}"
      onclick={() => (tab = 'verify')}>{m.usersui_verifyCode()}</Button
    >
    <Button variant="ghost" size="xs" class="ml-auto text-muted text-xs" onclick={onCancel}
      >✕</Button
    >
  </div>

  <label class="grid grid-cols-[80px_1fr] gap-2 items-center text-xs">
    <span class="text-muted">{m.usersui_channel()}</span>
    <Select ariaLabel={m.usersui_channel()} bind:value={channel} size="sm">
      {#each channels as c (c)}<option value={c}>{c}</option>{/each}
    </Select>
  </label>
  <label class="grid grid-cols-[80px_1fr] gap-2 items-center text-xs">
    <span class="text-muted">{m.usersui_userId()}</span>
    <input
      class="bg-bg border border-border rounded px-2 py-1"
      bind:value={channelUserId}
      placeholder={m.usersui_userIdPlaceholder()}
    />
  </label>

  {#if tab === 'manual'}
    <label class="grid grid-cols-[80px_1fr] gap-2 items-center text-xs">
      <span class="text-muted">{m.usersui_display()}</span>
      <input class="bg-bg border border-border rounded px-2 py-1" bind:value={displayName} />
    </label>
    <Button
      variant="primary"
      size="sm"
      class="w-full"
      disabled={busy || !channel || !channelUserId}
      onclick={attachManual}>{m.usersui_attach()}</Button
    >
  {:else}
    {#if !requestId}
      <Button
        variant="primary"
        size="sm"
        class="w-full"
        disabled={busy || !channel || !channelUserId}
        onclick={sendCode}>{m.usersui_sendCode()}</Button
      >
    {:else}
      <label class="grid grid-cols-[80px_1fr] gap-2 items-center text-xs">
        <span class="text-muted">{m.usersui_code()}</span>
        <input
          class="bg-bg border border-border rounded px-2 py-1 tracking-widest"
          bind:value={code}
          placeholder="000000"
        />
      </label>
      <Button
        variant="primary"
        size="sm"
        class="w-full"
        disabled={busy || code.length !== 6}
        onclick={confirmCode}>{m.usersui_confirmCode()}</Button
      >
    {/if}
  {/if}
</div>
