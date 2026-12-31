<script lang="ts">
  import { Button } from '$lib/components/ui';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  const operation = $derived(
    !data.visibility ? 'apply' : data.visibility === 'shown' ? 'remove' : 'restore',
  );
</script>

<section class="flex flex-col gap-4 p-4">
  <h1 class="t-heading">Loans pack preview</h1>
  <p class="t-body">One table with synthetic invoices and a status filter.</p>
  <p class="t-caption">Version {data.release.version}</p>
  <form method="POST" action={'?/' + operation}>
    <input type="hidden" name="org" value={data.org} />
    <input type="hidden" name="version" value={data.release.version} />
    <input type="hidden" name="digest" value={data.release.digest} />
    <Button type="submit" disabled={operation === 'restore' && !data.supported}>
      {operation === 'apply' ? 'Apply' : operation === 'remove' ? 'Remove' : 'Restore'}
    </Button>
  </form>
</section>
