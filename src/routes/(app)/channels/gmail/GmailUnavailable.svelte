<script lang="ts">
  import { Button, PageHeader } from '$lib/components/ui';
  import { AppViewport, PageBody, PageShell } from '$lib/components/ui/foundations';
  import * as m from '$lib/paraglide/messages';
</script>

<AppViewport>
  <div data-part="route-viewport" class="flex min-h-0 flex-1 flex-col overflow-y-auto">
    <PageShell archetype="form" labelledBy="gmail-unavailable-title">
      <PageHeader
        titleId="gmail-unavailable-title"
        title={m.gmailch_unavailableTitle()}
        subtitle={m.gmailch_unavailableDescription()}
        accessTarget={null}
        documentTitle={false}
      />
      <PageBody width="content">
        <Button href="/channels" variant="secondary" size="touch" class="gmail-unavailable-back">
          {m.gmailch_backToChannels()}
        </Button>
      </PageBody>
    </PageShell>
  </div>
</AppViewport>

<style>
  :global(.gmail-unavailable-back) {
    min-block-size: var(--control-height-touch);
    min-inline-size: var(--control-height-touch);
  }
</style>
