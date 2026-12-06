<script module lang="ts">
  // /pos/tickets/[id]: the real POS module layout and sale ticket body inside the app shell.
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import AppShell from './_fixtures/AppShell.svelte';
  import ModuleLayout from '../../../routes/(app)/pos/+layout.svelte';
  import PageBody from '../../../routes/(app)/pos/tickets/[id]/PageBody.svelte';
  import { collapsedRail, pageAt } from './_fixtures/shell';
  import { posLayoutData } from './_fixtures/pos';
  import { ticketData } from './_fixtures/pos-ticket';

  const { Story } = defineMeta({
    title: 'Layouts/POS/Ticket',
    tags: ['autodocs'],
    beforeEach: collapsedRail,
    parameters: { layout: 'fullscreen', ...pageAt('/pos/tickets/t-demo-1', posLayoutData) },
  });

  /** On a phone the ticket's cards never overlap, and the page body never scrolls sideways (the
   *  lines table scrolls inside its own card, so its pinned actions column stays in view). */
  const cardsStayApart = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const body = canvasElement.querySelector<HTMLElement>('[data-component="page-body"]');
    const cards = [
      ...canvasElement.querySelectorAll<HTMLElement>('[data-component="page-body"] section.card'),
    ];
    if (!body || cards.length < 4) throw new Error(`ticket not rendered (${cards.length} cards)`);
    const boxes = cards.map((c) => c.getBoundingClientRect());
    const problems: string[] = [];
    boxes.forEach((a, i) =>
      boxes.slice(i + 1).forEach((b, j) => {
        const overlap =
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1 &&
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1;
        if (overlap) problems.push(`card ${i + 1} overlaps card ${i + j + 2}`);
      }),
    );
    if (body.scrollWidth > body.clientWidth + 1)
      problems.push(`page body scrolls sideways (${body.scrollWidth} > ${body.clientWidth})`);
    if (problems.length) throw new Error(`ticket layout: ${problems.join('; ')}`);
  };
</script>

{#snippet screen()}
  <AppShell>
    <ModuleLayout>
      <PageBody data={ticketData} />
    </ModuleLayout>
  </AppShell>
{/snippet}

<Story name="Default">
  {#snippet template()}{@render screen()}{/snippet}
</Story>

<Story
  name="Default · Phone"
  globals={{ viewport: { value: 'phone', isRotated: false } }}
  play={cardsStayApart}
>
  {#snippet template()}{@render screen()}{/snippet}
</Story>
