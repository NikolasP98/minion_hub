<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { PublicTaskShell } from '$lib/components/ui/foundations';
  import { Button, Input } from '$lib/components/ui';

  // The whole page for signed-out tasks: login, recovery, invitations, booking.
  const { Story } = defineMeta({
    title: 'Atoms/Layout/PublicTaskShell',
    component: PublicTaskShell,
    tags: ['autodocs'],
    parameters: { layout: 'fullscreen' },
  });
</script>

<Story name="Sign in">
  {#snippet template()}
    <PublicTaskShell
      eyebrow="Minion"
      title="Sign in"
      description="Use the email your organization invited."
    >
      <div class="flex flex-col gap-4">
        <Input label="Email" type="email" />
        <Button variant="primary" size="touch">Continue</Button>
      </div>
    </PublicTaskShell>
  {/snippet}
</Story>
