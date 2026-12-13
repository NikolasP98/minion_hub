<script lang="ts">
  import { onMount } from 'svelte';
  import PageBody from '../../../../routes/(app)/crm/[contactId]/PageBody.svelte';
  import { contactData } from './crm-contact';

  type Snapshot = {
    name: string;
    owner: string | null;
    finance: boolean;
    canAnalyze?: boolean;
    ownerScope?: string | null;
  };
  let snapshot = $state.raw<Snapshot>({
    name: 'Journey authority fixture',
    owner: 'initial-owner',
    finance: true,
  });

  onMount(() => {
    const refresh = (event: Event) => (snapshot = (event as CustomEvent<Snapshot>).detail);
    window.addEventListener('fixture:journey-recheck', refresh);
    return () => window.removeEventListener('fixture:journey-recheck', refresh);
  });

  const data = $derived({
    ...contactData,
    contact: { ...contactData.contact, displayName: snapshot.name, ownerId: snapshot.owner },
    finance: snapshot.finance ? contactData.finance : null,
    journey: snapshot.finance
      ? contactData.journey
      : contactData.journey.filter(({ type }) => type !== 'purchase' && type !== 'reserve'),
    instagramRevision: 5,
    journeyAccess: {
      canAnalyze: snapshot.canAnalyze ?? true,
      canViewFinance: snapshot.finance,
      ownerScope: snapshot.ownerScope ?? null,
    },
  });
</script>

<PageBody {data} />
