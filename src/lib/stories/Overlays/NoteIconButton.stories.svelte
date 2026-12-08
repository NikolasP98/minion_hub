<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { iconSizes } from '$lib/components/ui';
  import NoteIconButton from '$lib/components/my-agent/NoteIconButton.svelte';

  // The icon picker opens from this trigger (note and artifact icons).
  const { Story } = defineMeta({
    title: 'Components/Overlays/NoteIconButton',
    component: NoteIconButton,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '460px' } } },
  });
</script>

<Story name="No icon">
  {#snippet template()}<NoteIconButton onpick={() => {}} size={iconSizes.lg} />{/snippet}
</Story>

<Story name="Emoji chosen">
  {#snippet template()}<NoteIconButton icon="📌" onpick={() => {}} size={iconSizes.lg} />{/snippet}
</Story>
