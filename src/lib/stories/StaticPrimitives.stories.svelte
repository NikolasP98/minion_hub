<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { Banner, CodeBlock, Collapsible, Kbd } from '$lib/components/ui';

  const { Story } = defineMeta({ title: 'Foundations/StaticPrimitives' });
</script>

<Story name="Banner">
  {#snippet template()}
    <div class="max-w-sm">
      <Banner label="Stock period warning" tone="warning">
        <p class="t-label">Stock period warning</p>
        <p class="t-body">Review the transaction date before saving.</p>
      </Banner>
    </div>
  {/snippet}
</Story>

<Story name="Disclosure">
  {#snippet template()}
    <div class="max-w-sm">
      <Collapsible label="Can I edit this later?">
        <p class="t-body mt-2">You can update it from your settings.</p>
        <a href="#settings" class="underline">Settings</a>
      </Collapsible>
    </div>
  {/snippet}
</Story>

<Story name="Tool Output">
  {#snippet template()}
    <CodeBlock ariaLabel="Tool result" code={'{\n  "ok": true,\n  "rows": 2\n}'} />
  {/snippet}
</Story>

<Story name="Keys">
  {#snippet template()}
    <p class="t-body">Press <Kbd text="Ctrl" /> + <Kbd text="K" /> to open the command menu.</p>
  {/snippet}
</Story>
