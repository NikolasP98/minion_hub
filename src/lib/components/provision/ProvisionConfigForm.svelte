<script lang="ts">
  import { isChannelOff } from '$lib/state/plugin-nav.svelte';
  import { provisionState, saveConfig } from '$lib/state/features/provision.svelte';
  import { Server, Bot, Package, Radio, Key, Save } from 'lucide-svelte';
  import { iconSizes, Button, NumberInput, Select } from '$lib/components/ui';
  import { Checkbox } from '@minion-stack/ui';
  import * as m from '$lib/paraglide/messages';

  interface Props {
    serverId: string;
  }

  let { serverId }: Props = $props();

  let saving = $state(false);

  async function handleSave() {
    saving = true;
    await saveConfig(serverId);
    saving = false;
  }
</script>

<div class="space-y-4">
  <!-- Connection -->
  <div class="bg-card border border-border rounded-lg px-5 py-4">
    <h3
      class="text-xs font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2"
    >
      <Server size={iconSizes.xs} class="text-muted-strong" />
      {m.provision_sshConnection()}
    </h3>
    <div class="space-y-2.5">
      <div>
        <label class="text-xs text-muted-foreground mb-1 block" for="ssh-host"
          >{m.provision_host()}</label
        >
        <input
          id="ssh-host"
          type="text"
          bind:value={provisionState.config.sshHost}
          placeholder={m.provision_hostPlaceholder()}
          class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground font-mono placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </div>
      <div class="grid grid-cols-2 gap-2.5">
        <div>
          <label class="text-xs text-muted-foreground mb-1 block" for="ssh-user"
            >{m.provision_user()}</label
          >
          <input
            id="ssh-user"
            type="text"
            bind:value={provisionState.config.sshUser}
            placeholder="root"
            class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
          />
        </div>
        <div>
          <label class="text-xs text-muted-foreground mb-1 block" for="ssh-port" id="ssh-port-label"
            >{m.provision_port()}</label
          >
          <NumberInput
            presentation="bare"
            id="ssh-port"
            labelledBy="ssh-port-label"
            bind:value={provisionState.config.sshPort}
            placeholder="22"
            class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
          />
        </div>
      </div>
    </div>
  </div>

  <!-- Agent -->
  <div class="bg-card border border-border rounded-lg px-5 py-4">
    <h3
      class="text-xs font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2"
    >
      <Bot size={iconSizes.xs} class="text-muted-strong" />
      {m.provision_agent()}
    </h3>
    <div class="space-y-2.5">
      <div>
        <label class="text-xs text-muted-foreground mb-1 block" for="agent-name"
          >{m.provision_name()}</label
        >
        <input
          id="agent-name"
          type="text"
          bind:value={provisionState.config.agentName}
          placeholder="minion"
          class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </div>
      <div class="grid grid-cols-2 gap-2.5">
        <div>
          <label
            class="text-xs text-muted-foreground mb-1 block"
            id="sandbox-mode-label"
            for="sandbox-mode">{m.provision_sandboxMode()}</label
          >
          <Select
            labelledBy="sandbox-mode-label"
            id="sandbox-mode"
            bind:value={provisionState.config.sandboxMode}
            size="md"
          >
            <option value="non-main">{m.provision_sandboxNonMain()}</option>
            <option value="always">{m.provision_sandboxAlways()}</option>
            <option value="never">{m.provision_sandboxNever()}</option>
          </Select>
        </div>
        <div>
          <label
            class="text-xs text-muted-foreground mb-1 block"
            id="dm-policy-label"
            for="dm-policy">{m.provision_dmPolicy()}</label
          >
          <Select
            labelledBy="dm-policy-label"
            id="dm-policy"
            bind:value={provisionState.config.dmPolicy}
            size="md"
          >
            <option value="pairing">{m.provision_dmPairing()}</option>
            <option value="solo">{m.provision_dmSolo()}</option>
            <option value="disabled">{m.provision_dmDisabled()}</option>
          </Select>
        </div>
      </div>
    </div>
  </div>

  <!-- Install -->
  <div class="bg-card border border-border rounded-lg px-5 py-4">
    <h3
      class="text-xs font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2"
    >
      <Package size={iconSizes.xs} class="text-muted-strong" />
      {m.provision_install()}
    </h3>
    <div class="grid grid-cols-2 gap-2.5">
      <div>
        <label
          class="text-xs text-muted-foreground mb-1 block"
          id="install-method-label"
          for="install-method">{m.provision_installMethod()}</label
        >
        <Select
          labelledBy="install-method-label"
          id="install-method"
          bind:value={provisionState.config.installMethod}
          size="md"
        >
          <option value="package">{m.provision_installPackage()}</option>
          <option value="source">{m.provision_installSource()}</option>
        </Select>
      </div>
      <div>
        <label
          class="text-xs text-muted-foreground mb-1 block"
          id="pkg-manager-label"
          for="pkg-manager">{m.provision_pkgManager()}</label
        >
        <Select
          labelledBy="pkg-manager-label"
          id="pkg-manager"
          bind:value={provisionState.config.pkgManager}
          size="md"
        >
          <option value="npm">npm</option>
          <option value="bun">bun</option>
        </Select>
      </div>
    </div>
  </div>

  <!-- Gateway -->
  <div class="bg-card border border-border rounded-lg px-5 py-4">
    <h3
      class="text-xs font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2"
    >
      <Radio size={iconSizes.xs} class="text-muted-strong" />
      {m.provision_gateway()}
    </h3>
    <div class="grid grid-cols-2 gap-2.5">
      <div>
        <label class="text-xs text-muted-foreground mb-1 block" for="gw-port" id="gw-port-label"
          >{m.provision_port()}</label
        >
        <NumberInput
          presentation="bare"
          id="gw-port"
          labelledBy="gw-port-label"
          bind:value={provisionState.config.gatewayPort}
          placeholder="18789"
          class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
        />
      </div>
      <div>
        <label class="text-xs text-muted-foreground mb-1 block" id="gw-bind-label" for="gw-bind"
          >{m.provision_bind()}</label
        >
        <Select
          labelledBy="gw-bind-label"
          id="gw-bind"
          bind:value={provisionState.config.gatewayBind}
          size="md"
        >
          <option value="loopback">{m.provision_bindLoopback()}</option>
          <option value="all">{m.provision_bindAll()}</option>
        </Select>
      </div>
    </div>
  </div>

  <!-- Channels -->
  <div class="bg-card border border-border rounded-lg px-5 py-4">
    <h3 class="text-xs font-semibold text-foreground uppercase tracking-wider mb-3">
      {m.provision_channels()}
    </h3>
    <div class="space-y-2">
      {#if !isChannelOff('whatsapp')}<Checkbox
          label="WhatsApp"
          bind:checked={provisionState.config.enableWhatsapp}
        />{/if}
      {#if !isChannelOff('telegram')}<Checkbox
          label="Telegram"
          bind:checked={provisionState.config.enableTelegram}
        />{/if}
      {#if !isChannelOff('discord')}<Checkbox
          label="Discord"
          bind:checked={provisionState.config.enableDiscord}
        />{/if}
    </div>
  </div>

  <!-- Credentials -->
  <div class="bg-card border border-border rounded-lg px-5 py-4">
    <h3
      class="text-xs font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2"
    >
      <Key size={iconSizes.xs} class="text-muted-strong" />
      {m.provision_credentials()}
    </h3>
    <div>
      <label class="text-xs text-muted-foreground mb-1 block" for="api-key"
        >{m.provision_apiKey()}</label
      >
      <input
        id="api-key"
        type="password"
        bind:value={provisionState.config.apiKey}
        placeholder="sk-ant-..."
        class="w-full bg-bg border border-border rounded px-2.5 py-1.5 text-sm text-foreground font-mono placeholder:text-muted-strong focus:outline-none focus:ring-1 focus:ring-focus-ring"
      />
      <p class="text-[length:var(--font-size-telemetry)] text-muted-strong mt-1">
        {m.provision_apiKeyHint()}
      </p>
    </div>
  </div>

  <!-- Save button -->
  <Button
    variant="primary"
    size="sm"
    type="button"
    class="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-accent text-accent-foreground border-none cursor-pointer transition-colors hover:opacity-90 disabled:opacity-50 w-full justify-center"
    disabled={provisionState.running}
    loading={saving}
    onclick={handleSave}
  >
    <Save size={iconSizes.sm} />
    {m.provision_saveConfiguration()}
  </Button>
</div>
