<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ReminderTestPhones from '$lib/components/scheduling/ReminderTestPhones.svelte';

  // Spec 139 §7. "Save list" resolves after a short wait and the saved list comes back as `phones`,
  // as the settings PUT + refresh does on the page.
  const store = (initial: string[] | null) => {
    let phones = $state(initial);
    return {
      get phones() {
        return phones;
      },
      save: (list: string[]) =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            phones = list.length ? list.map((p) => p.replace(/\D/g, '')) : null;
            resolve();
          }, 400),
        ),
    };
  };
  const off = store(null);
  const on = store(['51900000738', '51999000111']);

  const { Story } = defineMeta({
    title: 'Components/Scheduling/ReminderTestPhones',
    component: ReminderTestPhones,
    tags: ['autodocs'],
  });
</script>

<!-- Type a phone per line; "Save list" enables only when the list changed and every phone is valid. -->
<Story name="Off (empty list)">
  {#snippet template()}<ReminderTestPhones phones={off.phones} onsave={off.save} />{/snippet}
</Story>

<Story name="On (two phones)">
  {#snippet template()}
    <ReminderTestPhones phones={on.phones} onsave={on.save} />
  {/snippet}
</Story>
