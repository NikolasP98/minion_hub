<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { Badge, Button, Card, PageHeader } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import * as m from '$lib/paraglide/messages';
  import type { PageData, ActionData } from './$types';
  import Fields from './Fields.svelte';
  import Clinical from './Clinical.svelte';
  import Commercial from './Commercial.svelte';
  import Historical from './Historical.svelte';
  import Document from './Document.svelte';
  import ClinicEvents from './ClinicEvents.svelte';
  import ImportedHistory from './ImportedHistory.svelte';
  import ArchivedEncounter from './ArchivedEncounter.svelte';
  import { clinicDate } from './dates';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  type Entry = PageData['list'][number];
  const columns: DataColumn<Entry>[] = [
    { key: 'name', label: m.clinic_flow_patient(), custom: true, fill: true },
    { key: 'domain', label: m.clinic_flow_workflow(), custom: true },
    { key: 'revision', label: m.clinic_drafts_version() },
  ];
  const tags = {
    clinical: m.clinic_flow_consultation,
    historical: m.clinic_flow_transcription,
    commercial: m.clinic_flow_sale,
  };
  const mayStart = $derived(
    data.actor.role === 'doctor' ||
      (data.actor.role === 'cosmetologist' && data.actor.initialCosmetology),
  );
  const mayTranscribe = $derived(data.actor.role === 'digitizer');
  const selected = $derived(data.selected);
  function handoffUrl(arrivalId: string, caseId?: string, controlId?: string | null) {
    const query = new URLSearchParams({ arrival: arrivalId });
    if (caseId) query.set('case', caseId);
    if (controlId) query.set('control', controlId);
    return `/clinic/workflows?${query}`;
  }
  const authorizePrint: SubmitFunction = ({ formElement, formData }) => {
    const contactId = selected?.contactId;
    return async ({ result, update }) => {
      if (
        !formElement.isConnected ||
        !data.print ||
        !selected ||
        selected.id !== formData.get('id') ||
        selected.contactId !== contactId ||
        String(selected.revision) !== formData.get('revision') ||
        data.printChoice.variant !== formData.get('variant') ||
        String(data.printChoice.entry) !== formData.get('entry')
      )
        return;
      if (result.type === 'success' && result.data?.printable === true) window.print();
      else await update();
    };
  };
</script>

<PageShell archetype="collection" scroll="region" class="ph-no-capture">
  <PageHeader title={m.clinic_flow_workspace()} />
  <PageBody>
    {#if data.archivedEncounter && selected}
      <Button
        href={`/clinic/workflows?case=${selected.id}`}
        variant="secondary"
        data-sveltekit-preload-data="off"
        data-sveltekit-reload="true"
      >
        {m.clinic_source_back_to_case()}
      </Button>
      <ArchivedEncounter
        encounter={data.archivedEncounter}
        patient={selected.name}
        history={data.importedHistory}
        caseId={selected.id}
        filingOffer={data.archiveFilingOffer}
        filing={form?.archiveFiling}
        filingRequest={data.requestId}
      />
    {:else if data.print && selected}
      <Document {selected} summary={data.summary} choice={data.printChoice}>
        {#snippet printControl()}
          <form method="POST" action="?/authorizePrint" use:enhance={authorizePrint}>
            <input type="hidden" name="id" value={selected.id} />
            <input type="hidden" name="revision" value={selected.revision} />
            <input type="hidden" name="requestId" value={data.requestId} />
            <input type="hidden" name="variant" value={data.printChoice.variant} />
            <input type="hidden" name="entry" value={data.printChoice.entry} />
            <Button type="submit" variant="secondary">{m.clinic_flow_print()}</Button>
            {#if form?.rejected}<p role="alert">
                {m.clinic_flow_rejected({ reason: form.rejected })}
              </p>{/if}
          </form>
        {/snippet}
      </Document>
      {#if selected.domain === 'clinical' && data.printChoice.variant === 'case'}
        <div class="flex flex-wrap gap-2">
          {#each selected.body.controls as control, index (control.id)}
            {#if control.status === 'completed' && control.attendedAt}
              <Button
                variant="secondary"
                href={`/clinic/workflows?case=${selected.id}&view=print&document=control&entry=${index}`}
              >
                {m.clinic_flow_print_control_at({ date: clinicDate(control.attendedAt) })}
              </Button>
            {/if}
          {/each}
        </div>
      {:else if selected.domain === 'commercial'}
        <div class="flex flex-wrap gap-2">
          {#each selected.body.payments as payment, index (payment.id)}
            <Button
              href={`/clinic/workflows?case=${selected.id}&view=print&document=payment&entry=${index}`}
              variant="secondary"
            >
              {m.clinic_flow_print_payment({ number: String(index + 1) })}
            </Button>
          {/each}
          {#each selected.body.movements as _, index}
            <Button
              href={`/clinic/workflows?case=${selected.id}&view=print&document=movement&entry=${index}`}
              variant="secondary"
            >
              {m.clinic_flow_print_movement({ number: String(index + 1) })}
            </Button>
          {/each}
        </div>
      {/if}
      <Button variant="secondary" href={`/clinic/workflows?case=${selected.id}`}
        >{m.clinic_flow_back()}</Button
      >
    {:else}
      <Badge>{m.clinic_flow_rehearsal()}</Badge>
      {#if form?.rejected}
        <p role="alert">
          {form.rejected === 'stale-revision'
            ? m.clinic_flow_stale()
            : m.clinic_flow_rejected({ reason: form.rejected })}
        </p>
      {/if}
      {#if form?.saved}<p role="status">{m.clinic_reception_saved()}</p>{/if}
      {#if selected}
        <div class="flex flex-wrap gap-2">
          <Button href="/clinic/workflows" variant="secondary">{m.clinic_flow_case_list()}</Button>
          {#if data.mayPrint}<Button
              href={`/clinic/workflows?case=${selected.id}&view=print`}
              variant="secondary">{m.clinic_flow_print()}</Button
            >{/if}
        </div>
        {#if selected.domain === 'clinical'}
          {#if data.controlHandoff}
            <Button variant="secondary" href={handoffUrl(data.controlHandoff.id)}>
              {m.clinic_choose_control_case()}
            </Button>
          {/if}
          <ClinicEvents events={data.events} />
          {#if data.importedHistory}<ImportedHistory
              history={data.importedHistory}
              caseId={selected.id}
            />{/if}
          {#key `${selected.id}:${selected.contactId}:${data.controlHandoff?.id ?? ''}:${data.controlHandoff?.controlId ?? ''}`}
            <Clinical
              {selected}
              actor={data.actor}
              purchases={data.purchases}
              requestId={data.requestId}
              rowId={data.rowId}
              now={data.now}
              controlHandoff={data.controlHandoff}
            />
          {/key}
        {:else if selected.domain === 'commercial'}
          {#key data.receiptScope}
            <Commercial
              {selected}
              role={data.actor.role}
              handleCash={data.actor.handleCash}
              prices={data.prices}
              options={data.options}
              summary={data.summary}
              receiptScope={data.receiptScope ?? ''}
              requestId={data.requestId}
              rowId={data.rowId}
              now={data.now}
            />
          {/key}
        {:else}
          <Historical {selected} actor={data.actor} requestId={data.requestId} rowId={data.rowId} />
        {/if}
      {:else if data.controlHandoff}
        <Button href="/clinic/workflows" variant="secondary">{m.clinic_doctor_waiting()}</Button>
        <Card class="grid gap-3">
          <h2 class="t-title">{m.clinic_choose_control_case()}</h2>
          <ul class="flex flex-col gap-2">
            {#each data.controlHandoff.choices as choice (`${choice.caseId}:${choice.controlId ?? ''}`)}
              <li>
                <Button
                  variant="secondary"
                  href={handoffUrl(data.controlHandoff.id, choice.caseId, choice.controlId)}
                >
                  {choice.scheduledAt
                    ? m.clinic_flow_print_control_at({ date: clinicDate(choice.scheduledAt) })
                    : m.clinic_consultation_at({ date: clinicDate(choice.consultationAt) })}
                </Button>
              </li>
            {:else}
              <li>{m.clinic_no_control_cases()}</li>
            {/each}
          </ul>
        </Card>
      {:else}
        {#if data.sections.calendar || data.sections.commercial}
          <nav aria-label={m.clinic_flow_workspace()} class="flex flex-wrap gap-2">
            <Button href="/clinic/workflows" variant="secondary">{m.clinic_flow_case_list()}</Button
            >
            {#if data.sections.calendar}<Button
                href="/clinic/workflows?view=controls"
                variant="secondary">{m.clinic_flow_calendar()}</Button
              >{/if}
            {#if data.sections.commercial}<Button
                href="/clinic/workflows?view=commercial"
                variant="secondary">{m.clinic_flow_commercial_queue()}</Button
              >{/if}
          </nav>
        {/if}
        {#if data.arrivals.length}
          <Card class="grid gap-3">
            <h2 class="t-title">{m.clinic_doctor_waiting()}</h2>
            <ul class="flex flex-col gap-2">
              {#each data.arrivals as arrival (arrival.id)}
                <li class="flex flex-wrap items-center gap-2">
                  <span>{arrival.name ?? m.clinic_reception_unnamed()}</span>
                  <span>{clinicDate(arrival.arrivedAt)}</span>
                  {#if arrival.visitKind === 'consultation'}
                    <form method="POST" action="?/openArrival" use:enhance>
                      <input type="hidden" name="arrivalId" value={arrival.id} />
                      <Button type="submit" variant="secondary"
                        >{m.clinic_take_consultation()}</Button
                      >
                    </form>
                  {:else}
                    <Button variant="secondary" href={handoffUrl(arrival.id)}
                      >{m.clinic_take_control()}</Button
                    >
                  {/if}
                </li>
              {/each}
            </ul>
          </Card>
        {/if}
        {#if data.view === 'cases' && (mayStart || mayTranscribe)}
          <Card>
            <form
              method="POST"
              action="?/search"
              use:enhance
              class="flex flex-wrap items-end gap-2"
            >
              <Fields
                fields={[{ name: 'query', label: m.clinic_reception_find(), required: true }]}
              />
              <Button type="submit" variant="secondary">{m.clinic_reception_search()}</Button>
            </form>
            {#if form?.matches}
              {#each form.matches as matched (matched.id)}
                <form
                  method="POST"
                  action="?/create"
                  use:enhance
                  class="flex flex-wrap items-center gap-2"
                >
                  <input type="hidden" name="id" value={matched.requestId} />
                  <input type="hidden" name="contact" value={matched.id} />
                  <span>{matched.name ?? m.clinic_reception_unnamed()}</span>
                  {#if mayStart}<Button
                      type="submit"
                      name="domain"
                      value="clinical"
                      variant="secondary">{m.clinic_flow_consultation()}</Button
                    >{/if}
                  {#if mayTranscribe}<Button
                      type="submit"
                      name="domain"
                      value="historical"
                      variant="secondary">{m.clinic_flow_transcription()}</Button
                    >{/if}
                </form>
              {:else}<p role="status">{m.clinic_reception_no_matches()}</p>{/each}
            {/if}
          </Card>
        {/if}
        {#if data.view === 'controls'}
          <ClinicEvents events={data.events} day={data.day} />
        {:else}
          <DataTable
            ariaLabel={data.view === 'commercial'
              ? m.clinic_flow_commercial_queue()
              : m.clinic_flow_case_list()}
            data={data.list}
            {columns}
            variant="plain"
            getRowId={(row) => row.id}
          >
            {#snippet cell(row: Entry, column: DataColumn<Entry>)}
              {#if column.key === 'name'}
                <Button href={`/clinic/workflows?case=${row.id}`} variant="ghost"
                  >{row.name ?? m.clinic_reception_unnamed()}</Button
                >
              {:else if column.key === 'domain'}{tags[row.domain]()}
              {/if}
            {/snippet}
          </DataTable>
        {/if}
      {/if}
    {/if}
  </PageBody>
</PageShell>
