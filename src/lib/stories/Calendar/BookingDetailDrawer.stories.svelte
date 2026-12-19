<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { fn, within } from 'storybook/test';
  import BookingDetailDrawer from '$lib/components/scheduling/BookingDetailDrawer.svelte';
  import * as m from '$lib/paraglide/messages';

  // The drawer fetches `${apiBase}/${bookingId}` itself; Storybook serves no
  // API, so an open drawer shows its loading → error path. The filled state
  // cannot be driven by props.
  // A two-service visit, served to the drawer's own fetch by the stories below. Invented data.
  const member = (id: string, seq: number, title: string, minutes: number, price: number) => ({
    id,
    seq,
    eventTypeId: `et-${id}`,
    eventTypeTitle: title,
    productId: null,
    minutes,
    status: 'accepted',
    paid: false,
    price,
    paidAmount: 0,
    currency: 'PEN',
    funding: 'cash',
    ticketIds: [],
    referenced: [],
  });
  const visitDetail = {
    booking: {
      id: 'b-visit',
      status: 'accepted',
      title: null,
      eventTypeId: 'et-b-visit',
      resourceId: 'r-ana',
      productId: null,
      partyId: null,
      startTime: '2026-12-04T15:00:00.000Z',
      endTime: '2026-12-04T16:30:00.000Z',
      attendeeName: 'Lucía Ferrand',
      attendeeEmail: null,
      attendeePhone: null,
      crmContactId: null,
      notes: null,
      clientNote: null,
      updatedAt: '2026-12-04T00:00:00.000Z',
    },
    eventType: { id: 'et-b-visit', title: 'Botulinum toxin, three zones' },
    resource: { id: 'r-ana', name: 'Ana Quispe', profileId: null },
    contact: null,
    statusHistory: [],
    grant: null,
    plan: null,
    series: null,
    accrual: null,
    tickets: [],
    tags: { own: [], contact: [], service: [] },
    visit: {
      groupId: 'g-visit',
      members: [
        member('b-visit', 0, 'Botulinum toxin, three zones', 60, 1450),
        member('b-visit-2', 1, 'Hydrafacial', 30, 350),
      ],
    },
    products: [
      { productId: 'p-spf50', name: 'Sunscreen SPF 50, 50 ml', unitPrice: 89, qty: 1, paid: false },
    ],
    unitPrice: 1450,
  };
  /** The drawer reads `/api/scheduling/bookings/b-visit` and a few side lists itself. */
  const serveVisit = () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/scheduling/bookings/b-visit')) return Response.json(visitDetail);
      if (url.includes('/api/tags')) return Response.json({ tags: [] });
      if (url.includes('/api/stock/accruals')) return Response.json({ accruals: [] });
      if (url.includes('/api/stock/consumption')) return Response.json([]);
      if (url.includes('/api/')) return new Response(null, { status: 404 });
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  };
  /** `status` 'accepted' is a confirmed visit before completion (spec 149 follow-up). */
  const serveCorrection = (retired = false, status = 'completed') => {
    const real = globalThis.fetch;
    const review = {
      booking: { ...visitDetail.booking, status, title: 'Rino Sculpt Aileene' },
      visit: {
        groupId: 'g-visit',
        members: [
          {
            ...member(
              'b-visit',
              0,
              retired ? 'Rino Sculpt Saypha' : 'Rino Sculpt Aileene',
              60,
              900,
            ),
            status,
          },
          ...(retired ? [] : [member('b-visit-2', 1, 'Rino Sculpt Saypha', 60, 900)]),
        ],
        ...(retired
          ? {
              retired: [
                {
                  bookingId: 'b-visit-2',
                  title: 'Rino Sculpt Aileene',
                  receiptId: 'correction-149',
                },
              ],
            }
          : {}),
      },
      serviceCorrectionHint: retired
        ? null
        : {
            bookingId: 'b-visit',
            lineId: 'line-149',
            productId: 'p-saypha',
            description: 'Rino Sculpt Saypha',
            ticketId: 'ticket-149',
            ticketLabel: 'POS-FIXTURE',
          },
    };
    let fixtureMode = 'in_place';
    const summary = () => ({
      mode: fixtureMode,
      originalBookingId: 'b-visit',
      survivingBookingId: fixtureMode === 'adopt' ? 'b-visit-2' : 'b-visit',
      previousTitle: 'Rino Sculpt Aileene',
      nextTitle: 'Rino Sculpt Saypha',
      saleLine: {
        humanId: 'POS-FIXTURE',
        ticketId: 'ticket-149',
        currency: 'PEN',
        action: fixtureMode === 'adopt' ? 'keep' : 'link',
        money: { total: '900.00' },
      },
      stockLines: [
        { itemId: 'a', itemName: 'Aileene Vol 3', qty: '1', action: 'reverse' },
        { itemId: 'b', itemName: 'Saypha Volume Plus', qty: '1', action: 'issue' },
      ],
    });
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/service-correction/preview')) {
        fixtureMode = JSON.parse(String(init?.body)).mode;
        return Response.json({
          ...summary(),
          previewHash: 'fixture',
          stock: { reverse: 'stock-old', issue: true, retain: null, reserve: false, recipe: [] },
        });
      }
      if (url.includes('/service-correction')) {
        const receipt = {
          ...summary(),
          correctionId: 'correction-149',
          reason: 'Wrong service',
          reversedEntryId: 'stock-old',
          issuedEntryId: 'stock-new',
          retainedEntryId: null,
        };
        return Response.json(init?.method === 'POST' ? { receipt } : receipt);
      }
      if (url.includes('/api/scheduling/event-types'))
        return Response.json({
          eventTypes: [
            { id: 'et-b-visit', title: 'Rino Sculpt Aileene', productId: 'p-aileene', length: 60 },
            { id: 'et-saypha', title: 'Rino Sculpt Saypha', productId: 'p-saypha', length: 60 },
          ],
        });
      if (url.includes('/api/scheduling/bookings/b-visit'))
        return Response.json({ ...visitDetail, ...review });
      if (url.includes('/api/tags')) return Response.json({ tags: [] });
      if (url.includes('/api/stock/accruals')) return Response.json({ accruals: [] });
      if (url.includes('/api/stock/consumption')) return Response.json([]);
      if (url.includes('/api/')) return new Response(null, { status: 404 });
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  };
  /** Every service and product row shows its name, nothing runs into the price, no action
   *  button is cut off by the list's edge, and every action button keeps its accessible name. */
  const serviceRowsReadable = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const root = canvasElement.ownerDocument;
    let rows: HTMLElement[] = [];
    for (let i = 0; i < 50 && rows.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 100));
      rows = [...root.querySelectorAll<HTMLElement>('.svc-row')];
    }
    if (rows.length < 3) throw new Error(`service and product rows not rendered (${rows.length})`);
    const overlaps = (a: DOMRect, b: DOMRect) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const problems: string[] = [];
    // Same query as app.css's touch-target rule: there, icon buttons must be 44px.
    const phone = canvasElement.ownerDocument.defaultView!.matchMedia(
      '(pointer: coarse), (max-width: 767.98px)',
    ).matches;
    for (const [i, row] of rows.entries()) {
      const list = row.closest('.svc-list')!.getBoundingClientRect();
      const title = row.querySelector<HTMLElement>('.svc-title')!.getBoundingClientRect();
      if (title.width < 48)
        problems.push(`row ${i + 1}: name is ${Math.round(title.width)}px wide`);
      const cells = ['.svc-title', '.svc-money', '.svc-meta', '.svc-acts']
        .map((sel) => [sel, row.querySelector<HTMLElement>(sel)?.getBoundingClientRect()] as const)
        .filter((c): c is readonly [string, DOMRect] => !!c[1]);
      for (const [j, [a, boxA]] of cells.entries())
        for (const [b, boxB] of cells.slice(j + 1))
          if (overlaps(boxA, boxB)) problems.push(`row ${i + 1}: ${a} runs into ${b}`);
      const namedButtons = within(row).queryAllByRole('button', { name: /\S/ });
      if (i < 2) {
        const trigger = within(row).queryByRole('button', {
          name: `Actions for ${row.querySelector('.svc-title')?.textContent?.trim()}`,
        });
        if (namedButtons.length !== 1 || trigger?.getAttribute('aria-haspopup') !== 'menu')
          problems.push(`row ${i + 1}: expected one named service menu trigger`);
      }
      for (const button of row.querySelectorAll<HTMLElement>('button')) {
        const box = button.getBoundingClientRect();
        if (phone && (box.width < 44 || box.height < 44))
          problems.push(
            `row ${i + 1}: "${button.getAttribute('aria-label')}" is ${Math.round(box.width)}×${Math.round(box.height)}px, under 44px`,
          );
        if (box.right > list.right + 1 || box.left < list.left - 1)
          problems.push(`row ${i + 1}: "${button.getAttribute('aria-label')}" is cut off`);
        if (!namedButtons.includes(button))
          problems.push(`row ${i + 1}: an action button has no name`);
      }
    }
    if (problems.length) throw new Error(`service rows: ${problems.join('; ')}`);
  };

  const { Story } = defineMeta({
    title: 'Components/Calendar/BookingDetailDrawer',
    component: BookingDetailDrawer,
    tags: ['autodocs'],
    args: {
      bookingId: null,
      timeZone: 'America/Lima',
      mutationScope: 'org-demo',
      resources: [
        { id: 'r-ana', name: 'Ana Quispe' },
        { id: 'r-luis', name: 'Luis Fernández de la Torre' },
      ],
      canEdit: true,
      onclose: fn(),
      onchanged: fn(),
      onnavigate: fn(),
      onpay: fn(),
    },
  });
</script>

<Story name="Closed" />
<Story name="Open (fetch fails)" args={{ bookingId: 'b-404' }} />
<Story name="Open, read-only" args={{ bookingId: 'b-404', canEdit: false, onpay: undefined }} />

<Story
  name="Service correction"
  args={{ bookingId: 'b-visit', canCorrect: true }}
  beforeEach={() => serveCorrection()}
/>

<Story
  name="Service correction before completion"
  args={{ bookingId: 'b-visit', canCorrect: true }}
  beforeEach={() => serveCorrection(false, 'accepted')}
  play={async ({ canvasElement }) => {
    const root = within(canvasElement.ownerDocument.body);
    const hint = m.sched_correction_hint({ service: 'Rino Sculpt Saypha', ticket: 'POS-FIXTURE' });
    await root.findByText(hint, undefined, { timeout: 5000 });
    await root.findByRole('button', { name: m.sched_correction_title() });
  }}
/>

<Story
  name="Retired service history"
  args={{ bookingId: 'b-visit', canCorrect: true }}
  beforeEach={() => serveCorrection(true)}
/>

<Story
  name="Open, two services"
  args={{ bookingId: 'b-visit' }}
  beforeEach={serveVisit}
  play={serviceRowsReadable}
/>

<Story
  name="Open, two services · Phone"
  args={{ bookingId: 'b-visit' }}
  beforeEach={serveVisit}
  globals={{ viewport: { value: 'phone', isRotated: false } }}
  play={serviceRowsReadable}
/>

<!-- Responsive: the drawer takes the full width on a phone; the actions row stacks below a 30rem container. -->
<Story
  name="Open (fetch fails) · Phone"
  args={{ bookingId: 'b-404' }}
  globals={{ viewport: { value: 'phone', isRotated: false } }}
/>
