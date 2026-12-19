<script lang="ts">
  // Stands in for the contact load: Storybook's invalidate only dispatches an
  // event. Before the switch a reload still admits offers; after the story
  // dispatches `fixture:pos-switched-off` it answers like the real recheck
  // once POS is off (no offers occupancy). Invented data only.
  import { onMount } from 'svelte';
  import PageBody from '../../../../routes/(app)/crm/[contactId]/PageBody.svelte';
  import { contactData } from './crm-contact';

  let canShowOffers = $state(true);
  onMount(() => {
    let switchedOff = false;
    const switchOff = () => (switchedOff = true);
    const reload = () => (canShowOffers = !switchedOff);
    window.addEventListener('fixture:pos-switched-off', switchOff);
    window.addEventListener('storybook:invalidate', reload);
    return () => {
      window.removeEventListener('fixture:pos-switched-off', switchOff);
      window.removeEventListener('storybook:invalidate', reload);
    };
  });
</script>

<PageBody data={{ ...contactData, canShowOffers, useOffersSlot: false }} />
