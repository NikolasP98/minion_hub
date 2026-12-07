<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ChapterEditor from '$lib/components/builder/ChapterEditor.svelte';

  // The skill editor's right-hand chapter panel, in a stage like the editor's own.
  const chapter = {
    id: 'ch-1',
    name: 'Confirm the appointment',
    description: 'Ask the patient to confirm or move tomorrow’s visit.',
    guide: 'Greet by first name, state the time, offer two other slots.',
    context: '',
    outputDef: 'confirmed | moved | no answer',
  };

  const { Story } = defineMeta({
    title: 'Components/Overlays/ChapterEditor',
    component: ChapterEditor,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '640px' } } },
  });
</script>

<Story name="Editing a chapter">
  {#snippet template()}
    <div style="display: flex; height: 600px;">
      <div style="flex: 1;"></div>
      <ChapterEditor
        {chapter}
        availableToolIds={['calendar.find_slots', 'whatsapp.send']}
        chapterToolIds={['whatsapp.send']}
        skillName="Appointment reminders"
        skillDescription="Remind patients the day before."
        onSave={() => {}}
        onClose={() => {}}
      />
    </div>
  {/snippet}
</Story>
