<script lang="ts">
  import { onMount } from 'svelte';
  import Reception from '../../../src/routes/(app)/clinic/reception/+page.svelte';
  import type { ComponentProps } from 'svelte';

  type Props = ComponentProps<typeof Reception>;
  let data: Props['data'] = $state({ arrivals: [], maySearchDocument: true });
  let form: Props['form'] = $state(null);
  let seen = new Set<string>();
  onMount(() => {
    window.addEventListener('clinic-fixture-submit', submit);
    return () => window.removeEventListener('clinic-fixture-submit', submit);
  });

  function submit(event: Event) {
    if (!(event instanceof CustomEvent)) return;
    const { action, fields } = event.detail as { action: string; fields: FormData };
    if (action === '?/search') {
      form = {
        matches: [
          {
            id: 'fixture-contact',
            requestId: '3b80c1fa-b42d-4cb9-8d7e-98d36b6b8439',
            name: 'Synthetic Patient',
          },
        ],
      };
    }
    if (action === '?/arrive') {
      const id = String(fields.get('id'));
      if (!seen.has(id)) {
        seen = new Set([...seen, id]);
        data.arrivals = [
          {
            id,
            name: 'Synthetic Patient',
            visitKind: fields.get('visitKind') === 'control' ? 'control' : 'consultation',
            status: 'waiting',
            arrivedAt: '2026-10-14T12:00:00Z',
          },
        ];
      }
      form = { saved: true };
    }
    if (action === '?/close') {
      const status = fields.get('status');
      if (status === 'attended' || status === 'withdrawn') {
        data.arrivals = data.arrivals.map((arrival) => ({ ...arrival, status }));
        form = { saved: true };
      }
    }
  }
</script>

<Reception {data} {form} />
